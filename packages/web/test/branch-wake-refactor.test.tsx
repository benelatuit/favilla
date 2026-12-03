import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBranchFamilies, lineageGeneration, liveGenerations, liveParents } from '../src/lib/branchTree';
import { forkCutEnd, replaceSessionRow, withoutSessionRows } from '../src/lib/store/branches';
import type { Message, SessionListItem, SessionView } from '../src/lib/types';

// Branching after an answer swept the cut across the background wakes that came later, so the branch drew work that
// belonged to the session the wake came back to. Deleting or replacing a branch left lone survivors wearing a branch
// mark, and a grandchild whose parent was gone fell out of its family.

const mock = vi.hoisted(() => ({ api: vi.fn() }));
// The api module and the store import each other, so the stand-in names what the page imports from it.
vi.mock('../src/lib/api', () => ({
  api: mock.api,
  ApiError: class ApiError extends Error {},
  blobUrl: (blob: string) => `/api/blob/${blob}`,
  connectEvents: () => () => {},
  fileToImage: async () => null,
  pictureData: async () => '',
}));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

const { actions, getState, setState } = await import('../src/lib/store');
const { Sidebar } = await import('../src/components/Sidebar');
const { SimpleHome } = await import('../src/components/SimpleHome');

// ── messages ─────────────────────────────────────────────────────────────────

const CARRY = 'Carry on with the work this was part of. If nothing is left to do, tell the user in a few lines what came of it.';
const wakeText = (job: string) =>
  `<harness-note>The background command ${job} ended with exit code 0 after 12 s: pnpm build\nIts last output:\nbuilt\n\n${CARRY}</harness-note>`;

const msg = (id: string, role: Message['role'], turn: string | undefined, origin?: Message['origin'], text = id): Message =>
  ({ id, role, origin, turn, time: 1, parts: [{ type: 'text', text }] }) as Message;
const toolCall = (id: string, turn: string): Message =>
  ({ id, role: 'assistant', turn, time: 1, parts: [{ type: 'tool_call', id: `c-${id}`, name: 'read', input: {} }] }) as unknown as Message;
const toolResult = (id: string, turn: string): Message =>
  ({ id, role: 'user', origin: 'tool', turn, time: 1, parts: [{ type: 'tool_result', callId: `c-${id}`, name: 'read', content: 'file' }] }) as unknown as Message;
const wake = (id: string, turn: string) => msg(id, 'user', turn, 'harness', wakeText(`job_${id}`));

/** u1 a1(tool) r1 a1b | idle wake w1 (its own turn) a2 | u3 a3. */
const idleWake = (): Message[] => [
  msg('u1', 'user', 't1', 'user'),
  toolCall('a1', 't1'),
  toolResult('r1', 't1'),
  msg('a1b', 'assistant', 't1'),
  wake('w1', 'tw'),
  msg('a2', 'assistant', 'tw'),
  msg('u3', 'user', 't3', 'user'),
  msg('a3', 'assistant', 't3'),
];

/** u1 a1(tool) r1 a1b | wake w1 inside the same turn a1c | u2. */
const ownWake = (): Message[] => [
  msg('u1', 'user', 't1', 'user'),
  toolCall('a1', 't1'),
  toolResult('r1', 't1'),
  msg('a1b', 'assistant', 't1'),
  wake('w1', 't1'),
  msg('a1c', 'assistant', 't1'),
  msg('u2', 'user', 't2', 'user'),
];

const idx = (ms: Message[], id: string) => ms.findIndex((m) => m.id === id);

describe('forkCutEnd', () => {
  it('cuts right before the message for `before`', () => {
    const ms = idleWake();
    expect(forkCutEnd(ms, idx(ms, 'a1b'), 'before')).toBe(idx(ms, 'a1b'));
    expect(forkCutEnd(ms, idx(ms, 'w1'), 'before')).toBe(idx(ms, 'w1'));
  });

  it('keeps the tool steps of the turn and stops right before an idle wake that started its own turn', () => {
    const ms = idleWake();
    expect(forkCutEnd(ms, idx(ms, 'u1'), 'after')).toBe(idx(ms, 'w1'));
    expect(forkCutEnd(ms, idx(ms, 'a1'), 'after')).toBe(idx(ms, 'w1'));
    expect(ms.slice(0, forkCutEnd(ms, idx(ms, 'a1'), 'after')).map((m) => m.id)).toEqual(['u1', 'a1', 'r1', 'a1b']);
  });

  it('stops right before a wake inside the same turn', () => {
    const ms = ownWake();
    expect(forkCutEnd(ms, idx(ms, 'a1'), 'after')).toBe(idx(ms, 'w1'));
  });

  it('stops at the next typed message when no wake came, and goes past a compaction or a note that is no wake', () => {
    const ms = [
      msg('u1', 'user', 't1', 'user'),
      msg('a1', 'assistant', 't1'),
      msg('n1', 'user', 't1', 'harness', 'Keep the answer short.'),
      msg('c1', 'user', 'tc', 'compaction', 'summary'),
      msg('a1b', 'assistant', 't1'),
      msg('u2', 'user', 't2', 'user'),
    ];
    expect(forkCutEnd(ms, idx(ms, 'a1'), 'after')).toBe(idx(ms, 'u2'));
    // A message with no turn recorded does not end the turn either.
    const old = [msg('u1', 'user', undefined, 'user'), msg('a1', 'assistant', undefined), msg('a1b', 'assistant', undefined), msg('u2', 'user', undefined, 'user')];
    expect(forkCutEnd(old, 1, 'after')).toBe(3);
  });

  it('runs to the end when nothing follows, and gives -1 back for a message not found', () => {
    const ms = [msg('u1', 'user', 't1', 'user'), msg('a1', 'assistant', 't1')];
    expect(forkCutEnd(ms, 1, 'after')).toBe(2);
    expect(forkCutEnd(ms, -1, 'after')).toBe(-1);
  });
});

// ── sessions ─────────────────────────────────────────────────────────────────

const CWD = 'C:/proj';
function item(id: string, created: number, over: Partial<SessionListItem> = {}): SessionListItem {
  return {
    id, title: `T-${id}`, cwd: CWD, created, updated: created, provider: 'p', model: 'm', effort: 'high', mode: 'build', profile: 'default', live: null,
    ...over,
  } as SessionListItem;
}
const A = () => item('A', 100);
const B = () => item('B', 200, { branchOf: { id: 'A', title: 'T-A', message: 'm1' } });
const C = () => item('C', 300, { branchOf: { id: 'B', title: 'T-B', message: 'm2', depth: 2, rootId: 'A' } });

const shape = (items: SessionListItem[]) =>
  buildBranchFamilies(items, null).map((f) => f.nodes.map((n) => `${n.item.id}:${n.depth}:${n.generation}:${n.totalBranches}`));

describe('live branch families', () => {
  it('A -> B: deleting either one leaves the other a plain session', () => {
    expect(shape([A(), B()])).toEqual([['A:0:0:1', 'B:1:1:0']]);
    expect(shape([A()])).toEqual([['A:0:0:0']]);
    expect(shape([B()])).toEqual([['B:0:0:0']]);
    expect(liveGenerations([B()]).get('B')).toBe(0);
  });

  it('A -> B -> C: deleting B hangs C on A, deleting A and B leaves C alone with no generation', () => {
    expect(shape([A(), B(), C()])).toEqual([['A:0:0:2', 'B:1:1:0', 'C:2:2:0']]);
    expect(shape([A(), C()])).toEqual([['A:0:0:1', 'C:1:1:0']]);
    expect(liveParents([A(), C()]).get('C')).toBe('A');
    expect(shape([C()])).toEqual([['C:0:0:0']]);
    // The depth C recorded (2) is never read for a session whose ancestors are gone.
    expect(lineageGeneration(C(), new Map([['C', C()]]))).toBe(0);
    expect(lineageGeneration(C(), new Map([['A', A()], ['C', C()]]))).toBe(1);
    expect(lineageGeneration(C())).toBe(0);
  });

  it('keeps branches of a deleted root together under the oldest of them', () => {
    const B2 = item('B2', 250, { branchOf: { id: 'A', title: 'T-A', message: 'm3' } });
    const D = item('D', 400, { branchOf: { id: 'gone', title: 'gone', message: 'm4', depth: 3, rootId: 'A' } });
    expect(shape([D, B2, B()])).toEqual([['B:0:0:2', 'B2:1:1:0', 'D:1:1:0']]);
  });

  it('hangs a branch of a session replaced in place on its replacement', () => {
    const Bx = item('Bx', 200, { branchOf: { id: 'A', title: 'T-A', message: 'm1' }, replaces: ['B'] });
    expect(shape([A(), Bx, C()])).toEqual([['A:0:0:2', 'Bx:1:1:0', 'C:2:2:0']]);
  });

  it('cuts a loop in the metadata instead of hanging on it', () => {
    const X = item('X', 1, { branchOf: { id: 'Y', title: 'Y', message: 'm' } });
    const Y = item('Y', 2, { branchOf: { id: 'X', title: 'X', message: 'm' } });
    const families = buildBranchFamilies([X, Y], null);
    expect(families.flatMap((f) => f.nodes).length).toBe(2);
  });
});

describe('the list as branches are deleted and replaced', () => {
  it('hangs the branches of a deleted session on its nearest listed ancestor', () => {
    const rows = withoutSessionRows([A(), B(), C()], new Set(['B']));
    expect(rows.map((s) => s.id)).toEqual(['A', 'C']);
    expect(rows[1].branchOf).toMatchObject({ id: 'A', title: 'T-A', rootId: 'A' });
    // With no ancestor left the branch keeps what it recorded, and the tree shows it as a plain session.
    const alone = withoutSessionRows([A(), B(), C()], new Set(['A', 'B']));
    expect(alone.map((s) => s.id)).toEqual(['C']);
    expect(liveGenerations(alone).get('C')).toBe(0);
  });

  it('A -> B -> C with B replaced in place by B2: C names B2 at once', () => {
    const B2 = { id: 'B2', title: 'T-B2' };
    setState({ sessions: [C(), B(), A()] });
    expect(replaceSessionRow('B', B2)).toBe(true);
    const rows = getState().sessions;
    expect(rows.map((s) => s.id)).toEqual(['C', 'B2', 'A']);
    expect(rows[0].branchOf).toMatchObject({ id: 'B2', title: 'T-B2', rootId: 'A' });
    expect(shape(rows)).toEqual([['A:0:0:2', 'B2:1:1:0', 'C:2:2:0']]);
  });

  it('a replaced root hands its root id on too', () => {
    const B2 = item('B2', 200, { branchOf: { id: 'A', title: 'T-A', message: 'm1' } });
    setState({ sessions: [C(), B2, B(), A()] });
    replaceSessionRow('A', { id: 'A2', title: 'T-A2' });
    const rows = getState().sessions;
    expect(rows.find((s) => s.id === 'C')!.branchOf).toMatchObject({ id: 'B', rootId: 'A2' });
    expect(rows.find((s) => s.id === 'B2')!.branchOf).toMatchObject({ id: 'A2', title: 'T-A2' });
  });
});

// ── what is drawn ────────────────────────────────────────────────────────────

const branchMarks = (html: string) => (html.match(/class="side-branch[ "]/g) ?? []).length + (html.match(/class="side-fork-tag/g) ?? []).length;
const treeToggles = (html: string) => (html.match(/side-tree-toggle/g) ?? []).length;
const simpleMarks = (html: string) => (html.match(/simple-row-branch/g) ?? []).length;

describe('branch marks in the sidebar and the simple home', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), innerWidth: 1200, innerHeight: 800 });
    mock.api.mockReset().mockImplementation(async (route: string) => {
      if (route.startsWith('/sessions?')) return getState().sessions;
      return {};
    });
    setState({ folder: CWD, recent: [CWD], pinned: [], collapsed: [], sessionGroups: [], activeId: null, session: null } as never);
  });
  afterEach(() => vi.unstubAllGlobals());

  const draw = () => ({
    side: renderToStaticMarkup(h(Sidebar, { onNavigate: () => {} })),
    simple: renderToStaticMarkup(h(SimpleHome)),
  });

  it('marks a live family and nothing else', () => {
    setState({ sessions: [A(), B(), C()] });
    const { side, simple } = draw();
    expect(treeToggles(side)).toBe(1);
    expect(branchMarks(side)).toBe(2);
    expect(simpleMarks(simple)).toBe(2);
  });

  it('A -> B: deleting B or A leaves no mark on the one left, on the very frame of the delete', async () => {
    for (const gone of ['B', 'A']) {
      setState({ sessions: [A(), B()], pinned: [] });
      const done = actions.deleteSessions([gone]);
      const { side, simple } = draw();
      expect(getState().sessions.map((s) => s.id)).toEqual([gone === 'B' ? 'A' : 'B']);
      expect(branchMarks(side)).toBe(0);
      expect(treeToggles(side)).toBe(0);
      expect(simpleMarks(simple)).toBe(0);
      await done;
    }
  });

  it('A -> B -> C: deleting B keeps C under A, deleting A and B leaves C unmarked', async () => {
    setState({ sessions: [A(), B(), C()] });
    let done = actions.deleteSessions(['B']);
    let drawn = draw();
    expect(getState().sessions.find((s) => s.id === 'C')!.branchOf?.id).toBe('A');
    expect(treeToggles(drawn.side)).toBe(1);
    expect(branchMarks(drawn.side)).toBe(1);
    expect(simpleMarks(drawn.simple)).toBe(1);
    await done;

    setState({ sessions: [A(), B(), C()] });
    done = actions.deleteSessions(['A', 'B']);
    drawn = draw();
    expect(branchMarks(drawn.side)).toBe(0);
    expect(treeToggles(drawn.side)).toBe(0);
    expect(simpleMarks(drawn.simple)).toBe(0);
    await done;
  });

  it('remove() takes the row out before the server answers', async () => {
    setState({ sessions: [A(), B()] });
    let answer!: () => void;
    mock.api.mockImplementation((route: string, opts?: { method?: string }) => {
      if (opts?.method === 'DELETE') return new Promise<void>((r) => (answer = r));
      if (route.startsWith('/sessions?')) return Promise.resolve(getState().sessions);
      return Promise.resolve({});
    });
    const done = actions.remove('B');
    expect(getState().sessions.map((s) => s.id)).toEqual(['A']);
    expect(branchMarks(draw().side)).toBe(0);
    answer();
    await done;
  });

  it('a pinned branch shows its mark only while its parent is listed', () => {
    setState({ sessions: [A(), B()], pinned: ['B'] });
    expect(draw().side).toMatch(/side-group is-pinned[\s\S]*class="side-branch/);
    setState({ sessions: [B()], pinned: ['B'] });
    expect(branchMarks(draw().side)).toBe(0);
  });
});

// ── the branch the timeline draws at once ────────────────────────────────────

describe('a branch made after an answer, while the server makes it', () => {
  afterEach(() => setState({ activeId: null, session: null, info: null } as never));

  it('draws the history up to the wake and asks the server for what follows it', () => {
    const messages = idleWake();
    const session = { meta: { id: 's1', title: 's1' }, messages, status: 'idle', pending: { permissions: [], questions: [], plans: [] } } as unknown as SessionView;
    setState({ activeId: 's1', session, info: { deltaViews: true, config: {} } } as never);
    mock.api.mockReset().mockImplementation(() => new Promise(() => {}));
    void actions.fork('a1', 'after');
    expect(getState().session!.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'r1', 'a1b']);
    const [route, init] = mock.api.mock.calls.find(([r]) => String(r).endsWith('/fork'))!;
    expect(route).toBe('/sessions/s1/fork');
    expect(init.body).toMatchObject({ message: 'a1', where: 'after', after: 'a1b', count: 4 });
  });

  it('a branch from before a wake cuts right at it', () => {
    const messages = ownWake();
    const session = { meta: { id: 's2', title: 's2' }, messages, status: 'idle', pending: { permissions: [], questions: [], plans: [] } } as unknown as SessionView;
    setState({ activeId: 's2', session, info: { deltaViews: true, config: {} } } as never);
    mock.api.mockReset().mockImplementation(() => new Promise(() => {}));
    void actions.fork('w1', 'before');
    expect(getState().session!.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'r1', 'a1b']);
    expect(mock.api.mock.calls.find(([r]) => String(r).endsWith('/fork'))![1].body).toMatchObject({ message: 'w1', where: 'before', count: 4 });
  });
});

// ── the wake row's own branch button ─────────────────────────────────────────

describe('the wake row', () => {
  it('offers a branch from before a wake that is its own message, and none for one a tool result carries', async () => {
    const { WakeLine } = await import('../src/components/timeline/WakeLine');
    const { parseWake } = await import('../src/lib/wake');
    const w = parseWake(wakeText('job_1'))!;
    setState({ info: { config: { language: 'en' } } } as never);
    const own = renderToStaticMarkup(h(WakeLine, { id: 'w1', wake: w }));
    expect(own).toContain('wake-branch');
    expect(own).toContain('aria-label="Branch from before this wake"');
    setState({ info: { config: { language: 'zh-CN' } } } as never);
    expect(renderToStaticMarkup(h(WakeLine, { id: 'w1', wake: w }))).toContain('aria-label="在此唤醒前分支"');
    setState({ info: null } as never);
    const carried = renderToStaticMarkup(h(WakeLine, { id: 'wake:r1', wake: w }));
    expect(carried).not.toContain('wake-branch');
    setState({ session: { meta: { id: 's3' }, messages: [], following: { pid: 1 } } as never });
    expect(renderToStaticMarkup(h(WakeLine, { id: 'w1', wake: w }))).not.toContain('wake-branch');
    setState({ session: null });
  });
});
