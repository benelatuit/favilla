import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionView } from '../src/lib/types';

const mock = vi.hoisted(() => {
  let scopedOpts: {
    initialActive: string | null;
    openPayload: () => { t: 'sub'; scope: number; active: string | null; after?: string };
    onBatch: (es: unknown[], cursor?: string) => void;
    onSync: (sync: { kind: 'replay' } | { kind: 'ready'; resumed: boolean; cursor?: string } | { kind: 'draft'; version: number; session: string | null; draft: unknown }) => void;
  } | null = null;
  let stateListener: ((s: 'open' | 'connecting' | 'offline') => void) | null = null;
  const follows: Array<{ scope: number; active: string | null }> = [];
  const apiCalls: string[] = [];

  return {
    get scoped() { return scopedOpts; },
    set scoped(v) { scopedOpts = v; },
    get stateListener() { return stateListener; },
    set stateListener(v) { stateListener = v; },
    follows,
    apiCalls,
  };
});

vi.mock('../src/lib/remote', () => ({
  remoteMode: true,
  remote: {
    state: 'open',
    request: vi.fn(async (_method: string, path: string) => {
      mock.apiCalls.push(path);
      if (path === '/info') return { s: 200, b: { cwd: '/proj', config: {}, ui: { folder: '/proj', session: 's1' } } };
      if (path === '/providers') return { s: 200, b: [] };
      if (path.startsWith('/sessions?')) return { s: 200, b: [{ id: 's1', cwd: '/proj', title: 'One', updated: 1 }, { id: 's2', cwd: '/proj', title: 'Two', updated: 2 }] };
      if (path === '/sessions/s1') return { s: 200, b: { meta: { id: 's1', cwd: '/proj', title: 'One' }, messages: [{ id: 'm1', role: 'user', time: 1, parts: [{ type: 'text', text: 'Hi 1' }] }], status: 'idle', activeStart: 0, turns: [], pending: { permissions: [], questions: [], plans: [] } } as unknown as SessionView };
      if (path === '/sessions/s2') return { s: 200, b: { meta: { id: 's2', cwd: '/proj', title: 'Two' }, messages: [{ id: 'm2', role: 'user', time: 2, parts: [{ type: 'text', text: 'Hi 2' }] }], status: 'idle', activeStart: 0, turns: [], pending: { permissions: [], questions: [], plans: [] } } as unknown as SessionView };
      return { s: 200, b: {} };
    }),
    onState: (cb: (s: 'open' | 'connecting' | 'offline') => void) => {
      mock.stateListener = cb;
      cb('open');
      return () => { mock.stateListener = null; };
    },
    subscribeScoped: (opts: NonNullable<typeof mock.scoped>) => {
      mock.scoped = opts;
      opts.openPayload();
      return {
        close: () => { mock.scoped = null; },
        follow: (scope: number, active: string | null) => { mock.follows.push({ scope, active }); },
      };
    },
  },
}));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

describe('mobile remoteMode lossless responsiveness', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    mock.scoped = null;
    mock.stateListener = null;
    mock.follows.length = 0;
    mock.apiCalls.length = 0;
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('coalesces multi-event remote frames into 1 store commit, flushes stream on the phone cadence, follows active session, and resumes via cursor without refetching view', async () => {
    const store = await import('../src/lib/store');
    await store.actions.boot();
    expect(store.getState().activeId).toBe('s1');
    expect(mock.follows.at(-1)).toEqual({ scope: 1, active: 's1' });

    // Ready handshake + server follow-draft acknowledgment marks scope 1 cursor-covered.
    mock.scoped!.onSync({ kind: 'ready', resumed: false, cursor: 'c-10' });
    await vi.advanceTimersByTimeAsync(0);
    mock.scoped!.onSync({ kind: 'draft', version: 1, session: 's1', draft: null });
    const callsAfterReady = mock.apiCalls.filter((p) => p === '/sessions/s1').length;

    // Count subscriber notifications for a 4-event frame: should notify once (batched), not 4 times!
    let renders = 0;
    const unsub = store.onState(() => { renders++; });
    mock.scoped!.onBatch(
      [
        { type: 'turn.start', sessionId: 's1', turn: 't1', time: 10 },
        { type: 'status', sessionId: 's1', status: 'running', time: 11 },
        { type: 'message.added', sessionId: 's1', time: 12, message: { id: 'u2', turn: 't1', role: 'user', origin: 'user', time: 12, parts: [{ type: 'text', text: 'Ping' }] } },
        { type: 'stream.start', sessionId: 's1', messageId: 'a2', model: 'm1', time: 13 },
      ],
      'c-14',
    );
    expect(renders).toBe(1);

    // A part's first words show on the next task; later chunks gather for the phone's cadence (64 ms) instead of a
    // Markdown render every 16 ms.
    mock.scoped!.onBatch([{ type: 'stream.text', sessionId: 's1', messageId: 'a2', index: 0, delta: 'Hello ' }], 'c-15');
    await vi.advanceTimersByTimeAsync(0); // first token at index 0 flushes on 0ms task
    expect(store.getState().drafts.get('a2')?.parts.get(0)?.text).toBe('Hello ');

    mock.scoped!.onBatch([{ type: 'stream.text', sessionId: 's1', messageId: 'a2', index: 0, delta: 'world!' }], 'c-16');
    await vi.advanceTimersByTimeAsync(16);
    expect(store.getState().drafts.get('a2')?.parts.get(0)?.text).toBe('Hello ');
    await vi.advanceTimersByTimeAsync(store.streamCadenceMs() - 16);
    expect(store.getState().drafts.get('a2')?.parts.get(0)?.text).toBe('Hello world!');

    // Reconnect with resumed=true and cursor c-16 skips re-downloading /sessions/s1!
    const payload = mock.scoped!.openPayload();
    expect(payload).toEqual({ t: 'sub', scope: 1, active: 's1', after: 'c-16' });
    mock.scoped!.onSync({ kind: 'replay' });
    mock.scoped!.onSync({ kind: 'ready', resumed: true, cursor: 'c-16' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.apiCalls.filter((p) => p === '/sessions/s1').length).toBe(callsAfterReady);

    // Switching sessions s1 -> s2 -> s1 restores cached s1 view synchronously on tap before RPC resolves.
    await store.actions.open('s2');
    expect(store.getState().session?.meta.id).toBe('s2');
    const reopenPromise = store.actions.open('s1');
    expect(store.getState().session?.meta.id).toBe('s1');
    await reopenPromise;

    unsub();
  });
});
