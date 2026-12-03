import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { ApiError, type ServerEvent } from '../src/lib/api';
import { pictureRefused } from '../src/lib/resend';
import type { Message, SessionListItem, SessionView, ToolResultPart } from '../src/lib/types';

// A message sent again, or a branch made, drew nothing until POST /fork answered, and then drew every earlier turn
// again from new objects; a branch opened from its source, or the source from its branch, downloaded the whole
// history the window already held; a phone waited for three requests before it opened its session.

const mock = vi.hoisted(() => ({
  event: (_: ServerEvent) => {},
  api: vi.fn(),
  remote: false,
}));
vi.mock('../src/lib/api', async (original) => ({
  ...(await original<typeof import('../src/lib/api')>()),
  api: mock.api,
  connectEvents: (event: typeof mock.event) => {
    mock.event = event;
    return () => {};
  },
}));
vi.mock('../src/lib/remote', async (original) => {
  const real = await original<typeof import('../src/lib/remote')>();
  return {
    ...real,
    get remoteMode() {
      return mock.remote;
    },
  };
});
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

let store: typeof import('../src/lib/store');
let views: typeof import('../src/lib/store/views');
let rows: SessionListItem[];
let info: Record<string, unknown>;
const served = new Map<string, SessionView>();
const paths: string[] = [];
const bodies = new Map<string, unknown>();

const msg = (id: string, role: 'user' | 'assistant', turn: string, parts?: Message['parts']): Message =>
  ({ id, role, origin: role === 'user' ? 'user' : undefined, turn, time: 1, parts: parts ?? [{ type: 'text', text: id }] }) as Message;
const read: ToolResultPart = { type: 'tool_result', callId: 'r1', name: 'read', content: 'file' } as ToolResultPart;

/** A conversation of two turns, the first with a tool step: u1 a1(tool) t1(result) a1b, u2 a2. */
const history = () => [
  msg('u1', 'user', 't1'),
  msg('a1', 'assistant', 't1', [{ type: 'tool_call', callId: 'r1', name: 'read', input: {} } as never]),
  msg('t1', 'user', 't1', [read]),
  msg('a1b', 'assistant', 't1'),
  msg('u2', 'user', 't2'),
  msg('a2', 'assistant', 't2'),
].map((m) => (m.id === 't1' ? ({ ...m, origin: 'tool' } as Message) : m));

/** The same messages as the server sends them again: equal, never the same objects. */
const copies = (ms: Message[]) => ms.map((m) => structuredClone(m));

function view(id: string, messages: Message[] = [], extra: Partial<SessionView> = {}): SessionView {
  return {
    meta: { id, cwd: '/project', title: id, updated: 123, model: 'm1', ...(extra.meta ?? {}) },
    messages, status: 'idle', activeStart: 0, turns: [], model: { id: 'm1' }, todos: [], usage: {},
    pending: { permissions: [], questions: [], plans: [] },
    live: { draft: null, turnStarted: null, running: [], children: [], background: [] },
    ...extra,
    ...(extra.meta ? { meta: { id, cwd: '/project', title: id, updated: 123, model: 'm1', ...extra.meta } } : {}),
  } as unknown as SessionView;
}

const row = (v: SessionView): SessionListItem => ({ ...v.meta, live: null });

function hold<T>(route: string) {
  const answer = Promise.withResolvers<T>();
  const fallback = mock.api.getMockImplementation()!;
  mock.api.mockImplementation((path: string, init?: { body?: unknown }) => {
    if (path !== route) return fallback(path, init);
    paths.push(path);
    if (init?.body !== undefined) bodies.set(path, init.body);
    return answer.promise;
  });
  return answer;
}

async function boot(open = 'a') {
  store = await import('../src/lib/store');
  views = await import('../src/lib/store/views');
  await store.actions.boot();
  if (open) await store.actions.open(open);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  mock.remote = false;
  served.clear();
  paths.length = 0;
  bodies.clear();
  info = { cwd: '/project', config: {} };
  served.set('a', view('a', history()));
  served.set('c', view('c'));
  rows = [row(served.get('a')!), row(served.get('c')!)];
  mock.api.mockReset().mockImplementation(async (path: string, init?: { body?: unknown }) => {
    paths.push(path);
    if (init?.body !== undefined) bodies.set(path, init.body);
    if (path === '/info') return info;
    if (path === '/providers') return [];
    if (path.startsWith('/sessions?')) return rows;
    if (path.startsWith('/bootstrap')) return {};
    const id = path.split('?')[0].split('/').at(-1)!;
    const v = served.get(id);
    if (!v) return [];
    // A server that knows `?after=&count=` answers with what comes after them when they match its history.
    const q = new URLSearchParams(path.split('?')[1] ?? '');
    const count = Number(q.get('count'));
    if (info.deltaViews && q.get('after') && count > 0 && v.messages[count - 1]?.id === q.get('after')) {
      return { ...v, messages: copies(v.messages.slice(count)), deltaFrom: count };
    }
    return { ...v, messages: copies(v.messages), ...(info.deltaViews ? { deltaFrom: 0 } : {}) };
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('sending a message again and branching', () => {
  it('cuts the conversation and shows the message sent again before the server answers, then keeps every earlier message object', async () => {
    await boot();
    const before = store.getState().session!;
    const held = before.messages;
    store.setUi({ editing: 'u2' });
    const answer = hold<SessionView>('/sessions/a/fork');
    const t0 = performance.now();
    const fork = store.actions.fork('u2', 'before', { text: 'Asked again.', replace: true });
    const took = performance.now() - t0;

    // Drawn in the same task as the call.
    const shown = store.getState().session!;
    assert.deepEqual(shown.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b']);
    held.slice(0, 4).forEach((m, i) => assert.strictEqual(shown.messages[i], m));
    assert.equal(shown.status, 'running');
    assert.equal(shown.preparing?.text, 'Asked again.');
    assert.equal(shown.preparing?.local, true);
    assert.equal(store.getState().ui.editing, null);
    assert.strictEqual(store.getState().results.get('r1'), before.messages[2].parts[0]);
    assert.ok(took < 50, `drawn in ${took} ms`);
    // A server that has not said it answers deltas gets the request as before.
    assert.deepEqual(Object.keys(bodies.get('/sessions/a/fork') as object).sort(), ['message', 'replace', 'text', 'undo', 'where']);

    const branch = [...copies(held.slice(0, 4)), msg('u3', 'user', 't3')];
    served.set('b', view('b', branch, { meta: { replaces: ['a'] } as never }));
    rows = [row(served.get('b')!), row(served.get('c')!)];
    answer.resolve({ ...served.get('b')!, messages: copies(branch) });
    await fork;

    const after = store.getState().session!;
    assert.equal(store.getState().activeId, 'b');
    assert.deepEqual(after.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b', 'u3']);
    held.slice(0, 4).forEach((m, i) => assert.strictEqual(after.messages[i], m, `message ${i} kept`));
    assert.strictEqual(store.getState().results.get('r1'), before.messages[2].parts[0]);
    // Kept for going back to it, drawn from what is held.
    assert.strictEqual(views.recentViews.get('b')?.session, after);
  });

  it('branches after a turn with only what the branch adds asked for, and draws the turn kept as it was', async () => {
    info = { cwd: '/project', config: {}, deltaViews: true };
    await boot();
    const held = store.getState().session!.messages;
    const answer = hold<SessionView>('/sessions/a/fork');
    const fork = store.actions.fork('a1', 'after');

    // After the turn: up to the next message the user wrote, the tool result and the last answer included.
    const shown = store.getState().session!;
    assert.deepEqual(shown.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b']);
    assert.equal(shown.status, 'idle');
    assert.equal(shown.preparing, null);
    assert.deepEqual(bodies.get('/sessions/a/fork'), { message: 'a1', where: 'after', undo: false, text: undefined, replace: false, after: 'a1b', count: 4 });

    served.set('b', view('b', copies(held.slice(0, 4)), { meta: { branchOf: { id: 'a', title: 'a', message: 'a1' } } as never }));
    rows = [row(served.get('b')!), ...rows];
    answer.resolve({ ...served.get('b')!, messages: [], deltaFrom: 4 });
    await fork;

    const after = store.getState().session!;
    assert.equal(after.meta.id, 'b');
    assert.equal(after.deltaFrom, undefined);
    assert.deepEqual(after.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b']);
    held.slice(0, 4).forEach((m, i) => assert.strictEqual(after.messages[i], m));

    // The source was kept whole, not as the cut drawn while the branch was made.
    paths.length = 0;
    const back = hold<SessionView>('/sessions/a?after=a2&count=6');
    const opening = store.actions.open('a');
    assert.deepEqual(store.getState().session!.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b', 'u2', 'a2']);
    back.resolve({ ...served.get('a')!, messages: [], deltaFrom: 6 });
    await opening;
    held.forEach((m, i) => assert.strictEqual(store.getState().session!.messages[i], m));
  });

  it('puts the conversation, its results and the open editor back when the server refuses a picture', async () => {
    await boot();
    const before = store.getState().session!;
    const results = store.getState().results;
    store.setUi({ editing: 'u2' });
    const answer = hold<SessionView>('/sessions/a/fork');
    const fork = store.actions.fork('u2', 'before', { text: 'With a picture.', images: [{ keep: 3 }] });
    assert.equal(store.getState().session!.messages.length, 4);
    assert.equal(store.getState().session!.preparing?.images, 1);
    assert.equal(store.getState().ui.editing, null);

    answer.reject(new ApiError(400, 'No such original image.'));
    const error = await fork.catch((e: unknown) => e);
    assert.ok(pictureRefused(error));
    assert.strictEqual(store.getState().session, before);
    assert.strictEqual(store.getState().results, results);
    assert.equal(store.getState().ui.editing, 'u2');
    assert.equal(store.getState().activeId, 'a');
  });

  it('rolls back on a network error, and asks again when something came for the session meanwhile', async () => {
    await boot();
    const answer = hold<SessionView>('/sessions/a/fork');
    const fork = store.actions.fork('u2', 'before', { text: 'Again.' });
    mock.event({ type: 'todos', sessionId: 'a', todos: [] } as unknown as ServerEvent);
    paths.length = 0;
    answer.reject(new TypeError('Failed to fetch'));
    await assert.rejects(fork, /Failed to fetch/);
    assert.equal(store.getState().session!.messages.length, 6);
    await vi.advanceTimersByTimeAsync(0);
    assert.ok(paths.some((p) => p.startsWith('/sessions/a')));
  });

  it('keeps the source whole when the user leaves while the branch is made', async () => {
    await boot();
    const held = store.getState().session!.messages;
    const answer = hold<SessionView>('/sessions/a/fork');
    const fork = store.actions.fork('u2', 'before', { text: 'Again.' });
    await store.actions.open('c');
    served.set('b', view('b', copies(held.slice(0, 4))));
    answer.resolve(served.get('b')!);
    await fork;
    assert.equal(store.getState().activeId, 'c');
    const hold2 = hold<SessionView>('/sessions/a');
    const opening = store.actions.open('a');
    assert.strictEqual(store.getState().session!.messages, held);
    hold2.resolve(served.get('a')!);
    await opening;
  });

  it('sends a fork body without a cursor when the message is not in hand', async () => {
    info = { cwd: '/project', config: {}, deltaViews: true };
    await boot();
    const before = store.getState().session;
    const answer = hold<SessionView>('/sessions/a/fork');
    const fork = store.actions.fork('gone', 'before', { text: 'x' });
    assert.strictEqual(store.getState().session, before);
    assert.deepEqual(Object.keys(bodies.get('/sessions/a/fork') as object).sort(), ['message', 'replace', 'text', 'undo', 'where']);
    served.set('b', view('b'));
    answer.resolve(served.get('b')!);
    await fork;
  });
});

describe('switching between a session and its branches', () => {
  it('draws the start a branch shares with the open session at once and asks only for the rest', async () => {
    info = { cwd: '/project', config: {}, deltaViews: true };
    const shared = history().slice(0, 4);
    served.set('b', view('b', [...copies(shared), msg('u3', 'user', 't3'), msg('a3', 'assistant', 't3')], { meta: { branchOf: { id: 'a', title: 'a', message: 'u2' } } as never }));
    rows = [row(served.get('b')!), ...rows];
    await boot();
    const held = store.getState().session!.messages;
    paths.length = 0;
    const answer = hold<SessionView>('/sessions/b?after=a1b&count=4');
    const opening = store.actions.open('b');

    const standIn = store.getState().session!;
    assert.equal(standIn.meta.id, 'b');
    assert.equal(standIn.sessionLoading, true);
    assert.deepEqual(standIn.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b']);
    held.slice(0, 4).forEach((m, i) => assert.strictEqual(standIn.messages[i], m));
    assert.ok(store.getState().results.has('r1'));
    assert.deepEqual(paths, ['/sessions/b?after=a1b&count=4']);

    answer.resolve({ ...served.get('b')!, messages: copies(served.get('b')!.messages.slice(4)), deltaFrom: 4 });
    await opening;
    const opened = store.getState().session!;
    assert.equal(opened.sessionLoading, undefined);
    assert.deepEqual(opened.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b', 'u3', 'a3']);
    held.slice(0, 4).forEach((m, i) => assert.strictEqual(opened.messages[i], m));
  });

  it('joins a whole view losslessly when the server does not answer the delta, keeping the shared objects', async () => {
    const shared = history().slice(0, 4);
    served.set('b', view('b', [...copies(shared), msg('u3', 'user', 't3')], { meta: { branchOf: { id: 'a', title: 'a', message: 'u2' } } as never }));
    rows = [row(served.get('b')!), ...rows];
    await boot();
    const held = store.getState().session!.messages;
    paths.length = 0;
    await store.actions.open('b');
    // Without deltaViews the view is asked for whole.
    assert.deepEqual(paths.filter((p) => p.startsWith('/sessions/b')), ['/sessions/b']);
    const opened = store.getState().session!;
    assert.deepEqual(opened.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b', 'u3']);
    held.slice(0, 4).forEach((m, i) => assert.strictEqual(opened.messages[i], m));
  });

  it('opens the source from a branch cut before its point with what they share, through the branch base', async () => {
    info = { cwd: '/project', config: {}, deltaViews: true };
    const shared = history().slice(0, 4);
    served.set('b', view('b', [...copies(shared), msg('u3', 'user', 't3')], { meta: { branchOf: { id: 'a', title: 'a', message: 'u2' }, base: { id: 'a', messages: 4 } } as never }));
    rows = [row(served.get('b')!), ...rows];
    await boot('b');
    const held = store.getState().session!.messages;
    assert.equal(views.recentViews.has('a'), false);
    paths.length = 0;
    const answer = hold<SessionView>('/sessions/a?after=a1b&count=4');
    const opening = store.actions.open('a');
    const standIn = store.getState().session!;
    assert.equal(standIn.sessionLoading, true);
    held.slice(0, 4).forEach((m, i) => assert.strictEqual(standIn.messages[i], m));
    answer.resolve({ ...served.get('a')!, messages: copies(served.get('a')!.messages.slice(4)), deltaFrom: 4 });
    await opening;
    const opened = store.getState().session!;
    assert.deepEqual(opened.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b', 'u2', 'a2']);
    held.slice(0, 4).forEach((m, i) => assert.strictEqual(opened.messages[i], m));
  });

  it('asks for the whole view again when the server answers a delta past the start it was given', async () => {
    info = { cwd: '/project', config: {}, deltaViews: true };
    served.set('b', view('b', [...copies(history().slice(0, 4)), msg('u3', 'user', 't3')], { meta: { branchOf: { id: 'a', title: 'a', message: 'u2' } } as never }));
    rows = [row(served.get('b')!), ...rows];
    await boot();
    const answer = hold<SessionView>('/sessions/b?after=a1b&count=4');
    const opening = store.actions.open('b');
    answer.resolve({ ...served.get('b')!, messages: [msg('u9', 'user', 't9')], deltaFrom: 9 });
    await opening;
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(store.getState().session!.messages.map((m) => m.id), ['u1', 'a1', 't1', 'a1b', 'u3']);
  });
});

describe('a phone', () => {
  const storage = new Map<string, string>();
  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('starts with one /bootstrap request and the session view beside it, and opens from that view', async () => {
    mock.remote = true;
    storage.set('favilla.session', '"a"');
    const fallback = mock.api.getMockImplementation()!;
    const boot = Promise.withResolvers<unknown>();
    mock.api.mockImplementation((path: string, init?: { body?: unknown }) => (path.startsWith('/bootstrap') ? (paths.push(path), boot.promise) : fallback(path, init)));
    store = await import('../src/lib/store');
    const started = store.actions.boot();
    await vi.advanceTimersByTimeAsync(0);
    // Both on their way before either answers: no waterfall.
    assert.deepEqual(paths, ['/bootstrap?limit=800', '/sessions/a']);
    boot.resolve({ info, providers: [], sessions: rows, session: null });
    await started;
    assert.equal(store.getState().session?.meta.id, 'a');
    assert.equal(store.getState().session?.messages.length, 6);
    assert.deepEqual(paths.filter((p) => p === '/info' || p === '/providers' || p.startsWith('/sessions?')), []);
    assert.equal(paths.filter((p) => p === '/sessions/a').length, 1);
  });

  it('falls back to the three requests when the computer predates /bootstrap', async () => {
    mock.remote = true;
    const fallback = mock.api.getMockImplementation()!;
    mock.api.mockImplementation((path: string, init?: { body?: unknown }) => {
      if (path.startsWith('/bootstrap')) return Promise.reject(new ApiError(404, 'Not found'));
      return fallback(path, init);
    });
    info = { cwd: '/project', config: {}, ui: { session: 'a' } };
    store = await import('../src/lib/store');
    await store.actions.boot();
    assert.ok(paths.includes('/info') && paths.includes('/providers') && paths.some((p) => p.startsWith('/sessions?')));
    assert.equal(store.getState().session?.meta.id, 'a');
  });
});

describe('packed answers over the sealed channel', () => {
  const pack = (value: unknown) => gzipSync(Buffer.from(JSON.stringify(value))).toString('base64url');

  it('unpacks a gzip answer into its body', async () => {
    const { gunzipJson, canDecompressGzip } = await import('../src/lib/remote');
    assert.equal(canDecompressGzip, true);
    const body = { meta: { id: 'a' }, messages: Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, text: '长'.repeat(50) })) };
    assert.deepEqual(await gunzipJson(pack(body)), body);
  });

  it('asks for packed answers and hands the waiting request the unpacked body, or an error for a broken one', async () => {
    const { remote } = await import('../src/lib/remote');
    const inner = remote as unknown as { started: boolean; ch: unknown; ws: unknown; answer: (m: unknown) => void };
    const sent: Record<string, unknown>[] = [];
    inner.started = true;
    inner.ch = { seal: async (text: string) => text };
    inner.ws = { send: (frame: string) => sent.push(JSON.parse(JSON.parse(frame).d)) };

    const asked = remote.request('GET', '/sessions/a');
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(sent[0], { t: 'req', id: sent[0].id, m: 'GET', p: '/sessions/a', gz: true });
    const body = { meta: { id: 'a' }, messages: [{ id: 'm1' }] };
    inner.answer({ t: 'res', id: sent[0].id, s: 200, gz: pack(body) });
    const answer = await asked;
    assert.equal(answer.s, 200);
    assert.deepEqual(answer.b, body);
    assert.equal('gz' in answer, false);

    // An answer sent plainly still goes as it came.
    const plain = remote.request('GET', '/info');
    await vi.advanceTimersByTimeAsync(0);
    inner.answer({ t: 'res', id: sent[1].id, s: 200, b: { ok: 1 } });
    assert.deepEqual((await plain).b, { ok: 1 });

    const broken = remote.request('GET', '/sessions/b');
    await vi.advanceTimersByTimeAsync(0);
    inner.answer({ t: 'res', id: sent[2].id, s: 200, gz: 'bm90IGd6aXA' });
    assert.equal((await broken).s, 502);
  });
});

describe('a branch drawn on from its source', () => {
  it('renders an answer once for every session, and a file or picture in it for its own', async () => {
    const { renderMarkdown } = await import('../src/lib/markdown');
    const text = '## Step 7\n\nThe parser keeps **7** tokens.\n\n```ts\nconst x = 7;\n```';
    const first = renderMarkdown(text, 'src-1');
    // The same string object: taken from the cache, not rendered again for the branch.
    assert.equal(renderMarkdown(text, 'branch-1'), first);
    assert.equal(renderMarkdown(text), first);
    const filed = 'Read `packages/core/src/store/sessions.ts:12` first.';
    assert.match(renderMarkdown(filed, 'src-1'), /data-session="src-1"/);
    assert.match(renderMarkdown(filed, 'branch-1'), /data-session="branch-1"/);
    assert.doesNotMatch(renderMarkdown(filed), /data-session/);
    const pictured = 'See ![shot](shots/a.png) here.';
    assert.match(renderMarkdown(pictured, 'src-1', 'm1'), /session=src-1/);
    assert.match(renderMarkdown(pictured, 'branch-1', 'm1'), /session=branch-1/);
  });

  it('starts the branch from the build of the session it was made from, keeping its items', async () => {
    const { cachedTimeline } = await import('../src/lib/timeline');
    const said = (id: string, role: 'user' | 'assistant', turn: string): Message =>
      ({ id, role, ...(role === 'user' ? { origin: 'user' } : {}), time: 1, turn, parts: [{ type: 'text', text: `${id} said this` }] }) as Message;
    const history = Array.from({ length: 6 }, (_, i) => [said(`u${i}`, 'user', `t${i}`), said(`a${i}`, 'assistant', `t${i}`)]).flat();
    const input = (messages: Message[], sessionId: string) => ({ messages, results: new Map(), running: new Map(), drafts: new Map(), live: false, embedded: false, sessionId });
    const source = cachedTimeline(input(history.slice(0, 8), 'src-2'));
    const branch = [...history.slice(0, 8), said('nu', 'user', 'tn')];
    const carried = cachedTimeline(input(branch, 'branch-2'), 'src-2');
    const kept = source.items.filter((item) => carried.items.includes(item)).length;
    // Every settled turn is kept; the one that was the end is settled anew under the new question.
    assert.ok(kept >= source.items.length - 2 && kept > 0, `${kept} of ${source.items.length} items kept`);
    assert.equal(carried.input.sessionId, 'branch-2');
    // Without the mark, a session with no build of its own is built afresh.
    const fresh = cachedTimeline(input(branch, 'branch-3'));
    assert.equal(source.items.filter((item) => fresh.items.includes(item)).length, 0);
    // The branch's own build is what it goes on from once it has one.
    const again = cachedTimeline(input(branch, 'branch-3'), 'src-2');
    assert.equal(again.items[0], fresh.items[0]);
  });
});
