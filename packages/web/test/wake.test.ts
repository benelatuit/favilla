import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WakeLine } from '../src/components/timeline/WakeLine';
import { buildFullTimeline, buildTimeline, type Item, type TimelineBuild } from '../src/lib/timeline';
import { foldTurns, startsTurn } from '../src/lib/turns';
import type { Message, ToolResultPart } from '../src/lib/types';
import { parseWake, wakeFailures, wakeOf, wakeWords, withAbout } from '../src/lib/wake';

// The engine's words (packages/core/src/agent/session.ts, wake() and the background reports), as a harness note.
const CARRY = 'Carry on with the work this was part of. If nothing is left to do, tell the user in a few lines what came of it.';
const note = (...reports: string[]) => `<harness-note>${[...reports].join('\n\n')}\n\n${CARRY}</harness-note>`;
const command = (id: string, exit: number | 'none', output = 'built in 3.2s') => `The background command ${id} ended with exit code ${exit} after 12 s: pnpm build\nIts last output:\n${output}`;

const say = (key: string) => key;

describe('a wake read from its harness note', () => {
  it('reads a command that ended, its id and its exit code', () => {
    expect(parseWake(note(command('job_1', 0)))).toEqual({ jobs: [{ kind: 'command', name: 'job_1', exit: 0, seconds: 12, command: 'pnpm build' }], still: [] });
    const bad = parseWake(note(command('job_2', 2)))!;
    expect(bad.jobs[0]).toMatchObject({ name: 'job_2', exit: 2, failed: true });
    expect(wakeFailures(bad)).toHaveLength(1);
    // Killed by a signal: no exit code at all.
    expect(parseWake(note(command('job_3', 'none')))!.jobs[0]).toMatchObject({ exit: null, failed: true });
  });

  it('reads sub-agents and tools, finished, failed and stopped, and what is still running', () => {
    const w = parseWake(
      note(
        'The background sub-agent "audit the parser" has finished. Its report:\nAll good.',
        'The background sub-agent "port the tests" has finished. Its report:\nIt failed: the fixture is missing.',
        'The background sub-agent "rename" was stopped by the user.\npartial',
        'The look call "shoot the page" in the background has finished. Its result:\nok',
        'Still running in the background: "lint", "bench".',
      ),
    )!;
    expect(w.jobs.map((j) => [j.kind, j.name, !!j.failed, !!j.stopped])).toEqual([
      ['agent', 'audit the parser', false, false],
      ['agent', 'port the tests', true, false],
      ['agent', 'rename', false, true],
      ['tool', 'shoot the page', false, false],
    ]);
    expect(w.still).toEqual(['lint', 'bench']);
  });

  it('does not take a report inside another report for one of its own', () => {
    // A command's output that happens to hold the engine's words is that command's output.
    const w = parseWake(note(command('job_1', 0, 'The background command job_9 ended with exit code 1 after 1 s: x')))!;
    expect(w.jobs.map((j) => j.name)).toEqual(['job_1']);
  });

  it('reads the older "Done in the background" list', () => {
    const w = parseWake('<harness-note>Done in the background:\n- job_4\n- "docs pass"\n\nCarry on with the work this was part of.</harness-note>')!;
    expect(w.jobs.map((j) => j.name)).toEqual(['job_4', 'docs pass']);
  });

  it('is no wake for other harness notes', () => {
    expect(parseWake('<harness-note>Rewrite your last answer more briefly.</harness-note>')).toBeNull();
    expect(wakeOf({ id: 'u', role: 'user', origin: 'user', time: 0, parts: [{ type: 'text', text: note(command('job_1', 0)) }] } as Message)).toBeNull();
  });

  it('says what came back in words, an abnormal exit marked apart', () => {
    const ok = wakeWords(parseWake(note(command('job_1', 0)))!, say);
    expect(ok).toMatchObject({ title: 'Background shell returned', job: 'job_1', what: 'pnpm build', took: '12s', going: 'Background shell {n} returned · carrying on'.replace('{n}', 'job_1') });
    expect(ok.fault).toBeUndefined();
    expect(wakeWords(parseWake(note(command('job_1', 137)))!, say)).toMatchObject({ title: 'Background shell ended with an error', fault: 'exit code 137' });
    expect(wakeWords(parseWake(note(command('job_1', 'none')))!, say).fault).toBe('no exit code');
    const many = wakeWords(parseWake(note(command('job_1', 0), command('job_2', 1)))!, say);
    expect(many.title).toBe('{n} background shells returned'.replace('{n}', '2'));
    expect(many.fault).toBe('1 ended with an error');
    expect(many.going).toBe('Background shell returned · carrying on');
    const agent = wakeWords(parseWake(note('The background sub-agent "audit" has finished. Its report:\nok'))!, say);
    expect(agent).toMatchObject({ title: 'Background sub-agent returned', what: 'audit', going: 'Background sub-agent returned · carrying on' });
    expect(agent.job).toBeUndefined();
  });
});

// ── the timeline across a wake ──────────────────────────────────────────────

const shell = (callId: string): ToolResultPart => ({
  type: 'tool_result',
  callId,
  name: 'shell',
  content: 'ok',
  display: { kind: 'terminal', command: 'pnpm build', output: 'ok', exitCode: 0, durationMs: 4, cwd: '/p' },
});

function turn(id: string, time: number, opener: Message, answer: string): { messages: Message[]; results: [string, ToolResultPart][] } {
  const call = `${id}-call`;
  return {
    messages: [
      opener,
      { id: `${id}-work`, turn: id, time: time + 1, role: 'assistant', stop: 'tool_use', parts: [{ type: 'tool_call', id: call, name: 'shell', input: { command: 'pnpm build' } }] },
      { id: `${id}-result`, turn: id, time: time + 2, role: 'user', origin: 'tool', parts: [shell(call)] },
      { id: `${id}-answer`, turn: id, time: time + 3, role: 'assistant', stop: 'end', parts: [{ type: 'text', text: answer }] },
    ] as Message[],
    results: [[call, shell(call)]],
  };
}

const user = (id: string, time: number, text: string) => ({ id: `${id}-user`, turn: id, time, role: 'user', origin: 'user', parts: [{ type: 'text', text }] }) as Message;
const wake = (id: string, time: number, text: string) => ({ id: `${id}-wake`, turn: id, time, role: 'user', origin: 'harness', synthetic: true, parts: [{ type: 'text', text }] }) as unknown as Message;

function conversation() {
  const a = turn('t1', 100, user('t1', 100, 'Build it in the background'), 'Started the build as job_1; I will check when it ends.');
  const b = turn('t2', 200, wake('t2', 200, note(command('job_1', 0))), 'The build passed.');
  const c = turn('t3', 300, wake('t3', 300, note(command('job_2', 1, 'error TS2304'))), 'The second build failed; fixed the import.');
  return { messages: [...a.messages, ...b.messages, ...c.messages], results: new Map([...a.results, ...b.results, ...c.results]) };
}

const input = (messages: Message[], results: Map<string, ToolResultPart>) => ({ messages, results, running: new Map(), drafts: new Map(), live: false, embedded: false, sessionId: 's' });

const top = (items: Item[]) => items.map((it) => (it.kind === 'text' ? `text${it.final ? ':final' : ''}:${it.text.slice(0, 12)}` : it.kind));

describe('a turn the session woke for', () => {
  it('stands as a turn of its own, the answer before it kept above its line', () => {
    const { messages, results } = conversation();
    const items = buildFullTimeline(input(messages, results));
    expect(top(items)).toEqual(['user', 'work', 'text:final:Started the ', 'wake', 'work', 'text:final:The build pa', 'wake', 'work', 'text:final:The second b']);
    // Nothing of the turn before is folded into the next turn's steps.
    const works = items.filter((it): it is Extract<Item, { kind: 'work' }> => it.kind === 'work');
    for (const w of works) expect(w.items.some((it) => it.kind === 'text' && it.final)).toBe(false);
    const wakes = items.filter((it): it is Extract<Item, { kind: 'wake' }> => it.kind === 'wake');
    expect(wakes.map((w) => [w.wake.jobs[0].name, w.wake.jobs[0].exit])).toEqual([
      ['job_1', 0],
      ['job_2', 1],
    ]);
  });

  it('builds the same, message by message, as the whole conversation at once', () => {
    const { messages, results } = conversation();
    let built: TimelineBuild | undefined;
    for (let n = 1; n <= messages.length; n++) {
      const now = input(messages.slice(0, n), results);
      built = buildTimeline(now, built);
      expect(built.items, `after ${n} messages`).toEqual(buildFullTimeline(now));
    }
  });

  it('reads a session of the older kind, whose wakes carry the older words, the same way', () => {
    const a = turn('t1', 100, user('t1', 100, 'Go'), 'First answer.');
    const b = turn('t2', 200, wake('t2', 200, '<harness-note>Done in the background:\n- job_1\n\nCarry on with the work this was part of.</harness-note>'), 'Second answer.');
    const items = buildFullTimeline(input([...a.messages, ...b.messages], new Map([...a.results, ...b.results])));
    expect(top(items)).toEqual(['user', 'work', 'text:final:First answer', 'wake', 'work', 'text:final:Second answe']);
  });

  it('is a turn boundary for folding, as a user message is', () => {
    expect(startsTurn('wake')).toBe(true);
    expect(startsTurn('user')).toBe(true);
    expect(startsTurn('text')).toBe(false);
    type I = { kind: string; key: string; final?: boolean; steps?: { kind: string }[] };
    const items: I[] = [
      { kind: 'user', key: 'u' },
      { kind: 'process', key: 'p1', steps: [{ kind: 'tool' }] },
      { kind: 'text', key: 'a1', final: true },
      { kind: 'wake', key: 'w' },
      { kind: 'process', key: 'p2', steps: [{ kind: 'tool' }] },
      { kind: 'text', key: 'a2', final: true },
    ];
    const folded = foldTurns(items as never[], true) as unknown as { kind: string; key: string }[];
    expect(folded.map((it) => it.kind)).toEqual(['user', 'work', 'text', 'wake', 'work', 'text']);
  });
});

// ── every way a report comes back ───────────────────────────────────────────

const LOG = ' (full output log: C:/Users/me/.favilla/jobs/job_3.log)';
const long = (id: string, exit: number) =>
  `The background command ${id} ended with exit code ${exit} after 670 s: node "scripts/run-claude-v35.mjs" --all${LOG}\nIts last output:\n${Array.from({ length: 40 }, (_, i) => `line ${i} `.padEnd(100, '.')).join('\n')}`;

describe('what a report says of the command', () => {
  it('reads the command, without the log it points to, and how long it ran', () => {
    const w = parseWake(note(long('job_3', 0)))!;
    expect(w.jobs).toEqual([{ kind: 'command', name: 'job_3', exit: 0, seconds: 670, command: 'node "scripts/run-claude-v35.mjs" --all' }]);
    const words = wakeWords(w, say);
    expect(words.took).toBe('11m 10s');
    expect(words.what).toContain('run-claude-v35.mjs');
    expect(words.tip).toContain('job_3');
  });

  it('reads a command its start call described by that description', () => {
    const start = { id: 'a1', role: 'assistant', time: 1, turn: 't1', parts: [{ type: 'tool_call', id: 'c1', name: 'shell', input: { command: 'node run.mjs', description: 'Run the v35 benchmark', background: true } }] } as Message;
    const started: ToolResultPart = { type: 'tool_result', callId: 'c1', name: 'shell', content: 'Started background job job_3 (running). Output log: x.log\n' };
    const w = withAbout(parseWake(note(long('job_3', 0)))!, [start], new Map([['c1', started]]));
    expect(w.jobs[0].about).toBe('Run the v35 benchmark');
    expect(wakeWords(w, say).what).toBe('Run the v35 benchmark');
    // The card's job id finds it too, when the result's text has been released from memory.
    const card: ToolResultPart = { ...started, content: '', display: { kind: 'terminal', command: 'node run.mjs', output: '', exitCode: null, durationMs: 1500, cwd: '.', background: 'job_3' } };
    expect(withAbout(parseWake(note(long('job_3', 0)))!, [start], new Map([['c1', card]])).jobs[0].about).toBe('Run the v35 benchmark');
  });
});

describe('a report read before the turn ends, or with the results of a step', () => {
  const before = (...reports: string[]) => `<harness-note>${reports.join('\n\n')}\nTake it into account before you finish.</harness-note>`;
  const toolMessage = (id: string, ...extra: Message['parts']): Message => ({ id, role: 'user', origin: 'tool', time: 5, turn: 't1', parts: [shell(`${id}-c`), ...extra] }) as Message;

  it('reads the reports of a turn about to end, its closing words aside', () => {
    const w = parseWake(before(command('job_1', 0, 'done')))!;
    expect(w.jobs.map((j) => [j.name, j.exit, j.command])).toEqual([['job_1', 0, 'pnpm build']]);
    // Nothing came back, only what still runs: no wake.
    expect(parseWake(before('Still running in the background: "lint".'))).toBeNull();
  });

  it('reads a report a tool message took along, unwrapped', () => {
    const report = { type: 'text', synthetic: true, text: command('job_1', 2, 'error TS2304') } as const;
    const w = wakeOf(toolMessage('r1', report))!;
    expect(w.jobs[0]).toMatchObject({ kind: 'command', name: 'job_1', exit: 2, failed: true, command: 'pnpm build' });
  });

  it('takes nothing else in a tool message for a report: a steer, a note, words the user typed', () => {
    const steer = { type: 'text', synthetic: true, said: 'x', queueId: 'q', text: `User message sent mid-turn:\n${command('job_1', 0)}` } as const;
    const reminder = { type: 'text', synthetic: true, text: '<harness-note>Check the build before you answer.</harness-note>' } as const;
    const typed = { type: 'text', text: command('job_1', 0) } as const;
    expect(wakeOf(toolMessage('r2', steer, reminder, typed))).toBeNull();
    expect(wakeOf(toolMessage('r3'))).toBeNull();
  });

  it('reads a report whose preview was cut, the closing tag and the rest gone', () => {
    const full = note(long('job_3', 1), 'Still running in the background: "lint".');
    const cut = `${full.slice(0, 2000)}…`;
    expect(cut).not.toContain('</harness-note>');
    const w = parseWake(cut)!;
    expect(w.jobs).toEqual([{ kind: 'command', name: 'job_3', exit: 1, seconds: 670, command: 'node "scripts/run-claude-v35.mjs" --all', failed: true }]);
    // Cut in the command's own output, no part of which is read as another report.
    const inside = note(command('job_1', 0, 'x\n\nThe background command job_9 ended with exit code 1 after 1 s: y'));
    expect(parseWake(`${inside.slice(0, 140)}…`)!.jobs.map((j) => j.name)).toEqual(['job_1']);
  });
});

describe('work that came back in the middle of a turn', () => {
  const call = (id: string, command: string) => ({ type: 'tool_call', id, name: 'shell', input: { command } }) as const;
  const result = (callId: string): ToolResultPart => ({ ...shell(callId), callId });
  /**
   * One turn: started a build in the background, said a note, ran a check; the build ended while the check ran, so its
   * report came with the results of the check; the agent went on, ran one more step and answered.
   */
  function midTurn() {
    const messages = [
      user('t1', 100, 'Build it and check it'),
      { id: 'a1', turn: 't1', time: 101, role: 'assistant', stop: 'tool_use', parts: [call('c1', 'pnpm build')] },
      { id: 'r1', turn: 't1', time: 102, role: 'user', origin: 'tool', parts: [result('c1')] },
      { id: 'a2', turn: 't1', time: 103, role: 'assistant', stop: 'tool_use', parts: [{ type: 'text', text: 'Now checking the change set.' }, call('c2', 'git status')] },
      { id: 'r2', turn: 't1', time: 110, role: 'user', origin: 'tool', parts: [result('c2'), { type: 'text', synthetic: true, text: command('job_1', 0) }] },
      { id: 'a3', turn: 't1', time: 111, role: 'assistant', stop: 'tool_use', parts: [{ type: 'text', text: 'The build is in; serving it.' }, call('c3', 'pnpm serve')] },
      { id: 'r3', turn: 't1', time: 112, role: 'user', origin: 'tool', parts: [result('c3')] },
      { id: 'a4', turn: 't1', time: 130, role: 'assistant', stop: 'end', parts: [{ type: 'text', text: 'Built, checked and served.' }] },
    ] as Message[];
    return { messages, results: new Map(['c1', 'c2', 'c3'].map((c) => [c, result(c)])) };
  }

  it('starts a stretch of its own under a wake line, the work before it folded apart', () => {
    const { messages, results } = midTurn();
    const items = buildFullTimeline(input(messages, results));
    expect(top(items)).toEqual(['user', 'work', 'wake', 'work', 'text:final:Built, check']);
    const [before, after] = items.filter((it): it is Extract<Item, { kind: 'work' }> => it.kind === 'work');
    // The note before the check is a note of the work before the wake; none of it went into the work after.
    expect(before.answer).toBeUndefined();
    expect(before.items.map((it) => it.kind)).toEqual(['process', 'text', 'process']);
    expect(after.items.some((it) => it.kind === 'text' && it.text.startsWith('Now checking'))).toBe(false);
    const wake = items.find((it): it is Extract<Item, { kind: 'wake' }> => it.kind === 'wake')!;
    expect(wake.key).toBe('wake:r2');
    expect(wake.wake.jobs[0]).toMatchObject({ name: 'job_1', command: 'pnpm build' });
  });

  it('gives the last answer the figures of the whole turn: the work before the wake has no answer to carry them', () => {
    const { messages, results } = midTurn();
    const answers = buildFullTimeline(input(messages, results)).filter((it): it is Extract<Item, { kind: 'text' }> => it.kind === 'text' && !!it.final);
    expect(answers).toHaveLength(1);
    expect(answers[0].ledger?.runs).toHaveLength(3);
    expect(answers[0].ledger?.ms).toBe(130 - 100);
  });

  it('keeps an answer read again before the turn ends as the answer above the wake', () => {
    const a = turn('t1', 100, user('t1', 100, 'Build and test'), 'Tests pass; the build is still running.');
    const reread = { id: 't1-note', turn: 't1', time: 104, role: 'user', origin: 'harness', parts: [{ type: 'text', synthetic: true, text: `<harness-note>${command('job_1', 1, 'error')}\nTake it into account before you finish.</harness-note>` }] } as Message;
    const more = turn('t1', 105, reread, 'The build failed; fixed the import.');
    const later = more.messages.map((m, i) => (i ? ({ ...m, id: `x-${m.id}` } as Message) : m));
    const results = new Map([...a.results, ...more.results]);
    const items = buildFullTimeline(input([...a.messages, ...later], results));
    expect(top(items)).toEqual(['user', 'work', 'text:final:Tests pass; ', 'wake', 'work', 'text:final:The build fa']);
    const wake = items.find((it): it is Extract<Item, { kind: 'wake' }> => it.kind === 'wake')!;
    expect(wakeWords(wake.wake, say)).toMatchObject({ title: 'Background shell ended with an error', fault: 'exit code 1' });
    // Each answer carries its own stretch: the work before the wake, and the work after it.
    const answers = items.filter((it): it is Extract<Item, { kind: 'text' }> => it.kind === 'text' && !!it.final);
    expect(answers.map((a) => [a.ledger?.runs.length, a.ledger?.ms])).toEqual([
      [1, 103 - 100],
      [1, 108 - 104],
    ]);
    // Message by message, the same.
    let built: TimelineBuild | undefined;
    const all = [...a.messages, ...later];
    for (let n = 1; n <= all.length; n++) {
      const now = input(all.slice(0, n), results);
      built = buildTimeline(now, built);
      expect(built.items, `after ${n} messages`).toEqual(buildFullTimeline(now));
    }
  });

  it('builds the same, message by message, as the whole conversation at once', () => {
    const { messages, results } = midTurn();
    let built: TimelineBuild | undefined;
    for (let n = 1; n <= messages.length; n++) {
      const now = input(messages.slice(0, n), results);
      built = buildTimeline(now, built);
      expect(built.items, `after ${n} messages`).toEqual(buildFullTimeline(now));
    }
  });
});

describe('WakeLine markup', () => {
  it('renders rail mark and hairline without breathing dot, hiding raw job id when description exists', () => {
    const start = { id: 'a1', role: 'assistant', time: 1, turn: 't1', parts: [{ type: 'tool_call', id: 'c1', name: 'shell', input: { command: 'node run.mjs', description: 'Run the v35 benchmark', background: true } }] } as Message;
    const started: ToolResultPart = { type: 'tool_result', callId: 'c1', name: 'shell', content: 'Started background job job_3 (running).\n' };
    const described = withAbout(parseWake(note(long('job_3', 0)))!, [start], new Map([['c1', started]]));
    const html = renderToStaticMarkup(createElement(WakeLine, { id: 'w1', wake: described }));
    expect(html).not.toContain('wake-pulse');
    expect(html).toContain('wake-mark');
    expect(html).toContain('wake-rule');
    expect(html).toContain('Run the v35 benchmark');
    expect(html).not.toContain('class="wake-job');
    expect(html).toContain('job_3'); // preserved in aria-label & data-tip
    expect(html).not.toContain('wake-on'); // finished wake stays clean without trailing boilerplate

    // Without description, raw job id renders inline; live state renders wake-on; fault renders is-fault + wake-still.
    const raw = parseWake(note(command('job_9', 137), 'Still running in the background: "lint-watch".'))!;
    const liveHtml = renderToStaticMarkup(createElement(WakeLine, { id: 'w2', wake: raw, live: true }));
    expect(liveHtml).toContain('is-fault');
    expect(liveHtml).toContain('is-live');
    expect(liveHtml).toContain('class="wake-job mono">job_9</span>');
    expect(liveHtml).toContain('wake-on');
    expect(liveHtml).toContain('wake-still');
  });
});
