import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { checkpointHead, pendingRestore, pointPhrase, pointRef, RestoreAsk, RestoreView, skipReason } from '../src/components/tools/CheckpointTool';
import { translate } from '../src/lib/i18n';
import { stepOutcome, stepOutcomeDetail, toolKind, toolTarget } from '../src/lib/steps';
import { getState, setState } from '../src/lib/store';
import type { Message, SessionView, ToolResultPart } from '../src/lib/types';
import { undoneAt, undoPutBack } from '../src/lib/undo';

const en = (key: string) => key;
const zh = (key: string) => translate('zh-CN', key);
const clock = (time: number) => new Date(time).toTimeString().slice(0, 5);

const T0 = Date.UTC(2026, 0, 12, 9, 30);
const user = (turn: string, text: string, time: number): Message => ({ id: `u-${turn}`, role: 'user', origin: 'user', turn, time, parts: [{ type: 'text', text }] });
const reply = (turn: string, time: number, parts: Message['parts'] = [{ type: 'text', text: 'Done.' }]): Message => ({ id: `a-${turn}-${time}`, role: 'assistant', turn, time, parts });
const restoreResult = (point: string, restored: string[], skipped: { path: string; reason: string }[] = [], undoPoint = 'undo-1'): ToolResultPart => ({
  type: 'tool_result',
  callId: 'c1',
  name: 'checkpoint',
  content: JSON.stringify({ point, undoPoint, restored, skipped }),
  restore: { point, undoPoint, restored, skipped },
});
/** The note core appends when the user undoes a put-back, which the timeline does not draw. */
const harnessNote = (point: string, time: number): Message => ({
  id: `h-${time}`,
  role: 'user',
  origin: 'harness',
  turn: 't3',
  time,
  undonePoint: point,
  parts: [{ type: 'text', text: `<harness-note>The user undid the model restore using point ${point}.</harness-note>`, synthetic: true }],
});

const messages: Message[] = [
  user('t1', 'Move the login redirect behind the session check\nand keep the old path working', T0),
  reply('t1', T0 + 60_000),
  reply('t2', T0 + 600_000),
  user('t3', 'Put it back', T0 + 900_000),
  reply('t3', T0 + 960_000, [{ type: 'tool_call', id: 'c1', name: 'checkpoint', input: { action: 'restore', point: 't1' } }]),
  { id: 'r-t3', role: 'user', origin: 'tool', turn: 't3', time: T0 + 961_000, parts: [restoreResult('t1', ['src/auth/login.ts'], [], 'undo-7f3a')] },
];

describe('a checkpoint step', () => {
  it('has a kind of its own, and its title adds nothing the row does not say', () => {
    expect(toolKind('checkpoint')).toBe('checkpoint');
    expect(toolTarget('checkpoint', 'Checkpoint: restore')).toBe('');
    expect(toolTarget('checkpoint', 'checkpoint')).toBe('');
    expect(toolTarget('checkpoint', 'checkpoint src/a.ts, src/b.ts')).toBe('src/a.ts, src/b.ts');
  });

  it('reads a put-back the user did not allow as declined, said plainly', () => {
    const result = { content: 'Tool error: Restore was not approved.', isError: true };
    expect(stepOutcome({ result })).toBe('denied');
    expect(stepOutcomeDetail(result, zh)).toBe('这次退回没有获准');
    expect(stepOutcome({ result: { content: 'Tool error: Unknown restore point', isError: true } })).toBe('failed');
  });
});

describe('where a restore point sits', () => {
  it('names a turn by the first line of what the user wrote, or by its time when it has none', () => {
    expect(pointRef(messages, 't1')).toEqual({ kind: 'turn', text: 'Move the login redirect behind the session check', time: T0 });
    expect(pointRef(messages, 't2')).toEqual({ kind: 'turn', text: '', time: T0 + 600_000 });
  });

  it('names the point a put-back kept by when that put-back ran, and any other point as one set earlier', () => {
    expect(pointRef(messages, 'undo-7f3a')).toEqual({ kind: 'undo', time: T0 + 961_000 });
    expect(pointRef(messages, '9b2c4e1a-0000-4000-8000-000000000000')).toEqual({ kind: 'set' });
    expect(pointRef(undefined, 't1')).toEqual({ kind: 'set' });
  });

  it('says it as a place to go back to, or to compare with, and cuts a long message', () => {
    expect(pointPhrase(pointRef(messages, 't1'), zh, true)).toBe('到“Move the login redirect behind the…”之前');
    expect(pointPhrase(pointRef(messages, 't2'), zh, false)).toBe(`${clock(T0 + 600_000)} 之前`);
    expect(pointPhrase(pointRef(messages, 'undo-7f3a'), zh, true)).toBe(`到 ${clock(T0 + 961_000)} 那次退回之前`);
    expect(pointPhrase({ kind: 'set' }, zh, true)).toBe('到之前创建的还原点');
    // A CJK character takes two letters' room, and a cut inside a Latin word goes back to its space.
    const cjk = { kind: 'turn', text: '把登录跳转挪到会话检查后面，旧的 /signin 路径也要能用。', time: T0 } as const;
    expect(pointPhrase(cjk, zh, true)).toBe('到“把登录跳转挪到会话检查后面，旧的…”之前');
    expect(pointPhrase({ kind: 'turn', text: 'Fix the parser', time: T0 }, en, false)).toBe('before “Fix the parser”');
  });

  it('takes when the point was set from the put-back where the conversation does not say', () => {
    const set = { time: T0 + 300_000, turn: 't2', messageId: null };
    // A point the model set: by its time.
    expect(pointRef(messages, '9b2c4e1a-0000-4000-8000-000000000000', set)).toEqual({ kind: 'set', time: T0 + 300_000 });
    expect(pointPhrase(pointRef(messages, '9b2c4e1a-0000-4000-8000-000000000000', set), zh, true)).toBe(`到 ${clock(T0 + 300_000)} 创建的还原点`);
    expect(pointPhrase(pointRef(messages, '9b2c4e1a-0000-4000-8000-000000000000', set), zh, false)).toBe(`${clock(T0 + 300_000)} 创建的还原点`);
    // A turn's own point whose messages are not here (compacted away): the turn, by when it began.
    expect(pointRef([], 't0', { time: T0 - 60_000, turn: 't0', messageId: 'u-t0' })).toEqual({ kind: 'turn', text: '', time: T0 - 60_000 });
    // The conversation still names a turn it holds, and the point a put-back kept.
    expect(pointRef(messages, 't1', { time: T0 + 5, turn: 't1', messageId: 'u-t1' })).toEqual({ kind: 'turn', text: 'Move the login redirect behind the session check', time: T0 });
    expect(pointRef(messages, 'undo-7f3a', { time: T0 + 961_000, turn: 't3', messageId: null })).toEqual({ kind: 'undo', time: T0 + 961_000 });
    // No time of its own (a turn's point that only saw files the model wrote), and a result from before pointAt.
    expect(pointRef([], 't0', { time: 0, turn: 't0', messageId: null })).toEqual({ kind: 'set' });
    expect(pointRef([], 't0')).toEqual({ kind: 'set' });
  });
});

describe('whether a put-back can still be undone', () => {
  const note = harnessNote;
  const back = (point: string, isError = false): Message => ({
    id: `r-${point}-${isError}`,
    role: 'user',
    origin: 'tool',
    turn: 't5',
    time: T0 + 2_000_000,
    parts: [{ ...restoreResult(point, ['src/auth/login.ts'], [], 'undo-9'), isError }],
  });

  it('can until the user undoes it, and says when they did', () => {
    expect(undoneAt(messages, 'undo-7f3a')).toBeUndefined();
    expect(undoneAt([...messages, note('undo-7f3a', T0 + 990_000)], 'undo-7f3a')).toBe(T0 + 990_000);
    expect(undoneAt(undefined, 'undo-7f3a')).toBeUndefined();
  });

  it('cannot once the model has put files back to its point, though nothing says it was undone', () => {
    expect(undoneAt([...messages, back('undo-7f3a')], 'undo-7f3a')).toBe(0);
    // A put-back to it that failed used nothing.
    expect(undoneAt([...messages, back('undo-7f3a', true)], 'undo-7f3a')).toBeUndefined();
    // The user's undo stays what is said when the model goes back to the point after it.
    expect(undoneAt([...messages, note('undo-7f3a', T0 + 990_000), back('undo-7f3a')], 'undo-7f3a')).toBe(T0 + 990_000);
  });
});

describe('what a checkpoint row says', () => {
  const ref = pointRef(messages, 't1');
  it('keeps listing, creating and comparing to one line', () => {
    expect(checkpointHead({ action: 'list' }, { type: 'tool_result', callId: 'x', name: 'checkpoint', content: '{"points":[]}' }, ref, zh)).toMatchObject({ verb: '查看还原点', what: '', body: false });
    expect(checkpointHead({ action: 'create' }, undefined, ref, zh)).toMatchObject({ verb: '创建还原点', body: false });
    expect(checkpointHead({ action: 'diff', point: 't1' }, { type: 'tool_result', callId: 'x', name: 'checkpoint', content: '{}' }, ref, zh)).toMatchObject({ verb: '对比', what: '“Move the login redirect behind the…”之前', body: false });
  });

  it('counts the files put back, and the ones left', () => {
    const three = checkpointHead({ action: 'restore', point: 't1' }, restoreResult('t1', ['a.ts', 'b.ts', 'c.ts']), ref, zh);
    expect(three).toMatchObject({ verb: '退回 3 个文件', meta: undefined, body: true, copy: 'a.ts\nb.ts\nc.ts' });
    const some = checkpointHead({ action: 'restore', point: 't1' }, restoreResult('t1', ['a.ts'], [{ path: 'b.ts', reason: 'another_writer' }]), ref, en);
    expect(some).toMatchObject({ verb: 'Put back {n} file'.replace('{n}', '1'), meta: '1 skipped', body: true });
  });

  it('never says a put-back that changed nothing put anything back', () => {
    const left = checkpointHead({ action: 'restore', point: 't1' }, restoreResult('t1', [], [{ path: 'a.ts', reason: 'unverified_writer' }]), ref, zh);
    expect(left).toMatchObject({ verb: '未退回文件', meta: '跳过 1 个', body: true });
    const same = checkpointHead({ action: 'restore', point: 't1' }, restoreResult('t1', []), ref, zh);
    expect(same).toMatchObject({ verb: '未退回文件', meta: '已与那时相同', body: false });
    expect(checkpointHead({ action: 'restore', point: 't1' }, undefined, ref, zh)).toMatchObject({ verb: '退回', what: '到“Move the login redirect behind the…”之前' });
  });

  it('names no point a failed call could not find, and keeps the one a declined call named', () => {
    const error = (content: string): ToolResultPart => ({ type: 'tool_result', callId: 'x', name: 'checkpoint', content, isError: true });
    const unknown = pointRef(messages, 'no-such-point');
    expect(checkpointHead({ action: 'restore', point: 'no-such-point' }, error('Tool error: Unknown restore point'), unknown, zh)).toMatchObject({ verb: '退回', what: '' });
    expect(checkpointHead({ action: 'diff', point: 'no-such-point' }, error('Tool error: Unknown restore point'), unknown, zh)).toMatchObject({ verb: '对比', what: '' });
    expect(checkpointHead({ action: 'restore', point: 'no-such-point' }, error('Tool error: Restore was not approved.'), unknown, zh)).toMatchObject({ verb: '退回', what: '到之前创建的还原点' });
  });
});

describe('a put-back\'s files', () => {
  it('lists the files put back, then the ones left with why, each open to the file menu but a path that is not safe', () => {
    const restore = restoreResult('t1', ['src/auth/login.ts'], [
      { path: 'src/auth/session.ts', reason: 'another_writer' },
      { path: 'scripts/build.mjs', reason: 'unverified_writer' },
      { path: '.git/config', reason: 'unsafe_path' },
      { path: 'notes.txt', reason: 'EACCES: permission denied' },
    ]).restore!;
    const html = renderToStaticMarkup(<RestoreView restore={restore} cwd="/work/shop" t={zh} />);
    expect(html.indexOf('src/auth/login.ts')).toBeLessThan(html.indexOf('src/auth/session.ts'));
    expect(html).toContain('data-path="/work/shop/src/auth/login.ts"');
    expect(html).toContain('之后被你或别的会话改过');
    expect(html).toContain('之后被命令或别的程序改过，无法核对');
    expect(html).not.toContain('data-path="/work/shop/.git/config"');
    expect(html).toContain('EACCES: permission denied');
    expect(skipReason('too_large', en)).toBe('larger than 20 MB');
  });

  it('says beside a file that its undo left it as it was, and why, with what goes under the files', () => {
    const restore = restoreResult('t1', ['src/auth/login.ts', 'src/auth/router.ts']).restore!;
    const kept = [{ path: 'src/auth/router.ts', reason: 'unverified_writer' }];
    const html = renderToStaticMarkup(<RestoreView restore={restore} cwd="/work/shop" t={zh} kept={kept} foot={<div className="term-note">已在 09:47 撤销</div>} />);
    expect(html.match(/没有撤销：之后被命令或别的程序改过，无法核对/g)).toHaveLength(1);
    expect(html.indexOf('没有撤销')).toBeGreaterThan(html.indexOf('src/auth/router.ts'));
    expect(html.endsWith('</ul><div class="term-note">已在 09:47 撤销</div>')).toBe(true);
  });
});

describe('undoing a put-back', () => {
  const view = (list: Message[]) => setState({ session: { meta: { id: 's1' }, messages: list } as unknown as SessionView });
  /** Undo, and answer the dialog that asks first. */
  const undo = (yes = true) => {
    const done = undoPutBack('s1', 'undo-7f3a', zh);
    expect(getState().ui.dialog?.title).toBe('撤销这次退回？');
    getState().ui.dialog!.resolve(yes);
    return done;
  };
  const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
  afterEach(() => {
    vi.unstubAllGlobals();
    setState({ session: null, toasts: [] });
  });

  it('asks first, sends the point the put-back kept, and says what it did', async () => {
    const sent: { url: string; body: unknown }[] = [];
    const result = { restored: ['src/auth/login.ts'], skipped: [{ path: 'src/auth/router.ts', reason: 'another_writer' }] };
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(result), { status: 200 });
    });
    expect(await undo()).toEqual(result);
    expect(sent).toEqual([{ url: '/api/sessions/s1/undo', body: { point: 'undo-7f3a' } }]);
    expect(getState().toasts.at(-1)).toMatchObject({ text: '已恢复 1 个文件 · 跳过 1 个', level: 'info' });
  });

  it('sends nothing when the user says no', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await undo(false)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('tells a refusal while a step runs from one for a put-back undone already', async () => {
    vi.stubGlobal('fetch', answer(409, { error: 'Wait for the current operation to finish before undoing a restore.' }));
    view(messages);
    expect(await undo()).toBeNull();
    expect(getState().toasts.at(-1)).toMatchObject({ text: '请等正在运行的步骤结束后再撤销。', level: 'info' });
    view([...messages, harnessNote('undo-7f3a', T0 + 990_000)]);
    expect(await undo()).toBeNull();
    expect(getState().toasts.at(-1)).toMatchObject({ text: '这次退回已经撤销过了。', level: 'info' });
  });

  it('shows any other refusal in the engine\'s words', async () => {
    vi.stubGlobal('fetch', answer(403, { error: 'File restores are disabled in this session.' }));
    expect(await undo()).toBeNull();
    expect(getState().toasts.at(-1)).toMatchObject({ text: 'File restores are disabled in this session.', level: 'error' });
  });
});

describe('an approval card for a put-back', () => {
  const asking: Message[] = [...messages, reply('t4', T0 + 1_200_000, [{ type: 'tool_call', id: 'c9', name: 'checkpoint', input: { action: 'restore', point: 't1', paths: ['src/auth/login.ts'] } }])];
  it('finds the call that asks among the running ones', () => {
    expect(pendingRestore(asking, new Map([['c9', {}]]))).toEqual({ action: 'restore', point: 't1', paths: ['src/auth/login.ts'] });
    expect(pendingRestore(asking, new Map())).toBeUndefined();
  });

  it('names the point and the files, or every file changed since', () => {
    const named = renderToStaticMarkup(<RestoreAsk input={{ action: 'restore', point: 't1', paths: ['src/auth/login.ts'] }} messages={messages} t={zh} />);
    expect(named).toContain('到“Move the login redirect behind the…”之前');
    expect(named).toContain('src/auth/login.ts');
    const all = renderToStaticMarkup(<RestoreAsk input={{ action: 'restore', point: 't2' }} messages={messages} t={zh} />);
    expect(all).toContain('那之后改过的所有文件');
  });
});
