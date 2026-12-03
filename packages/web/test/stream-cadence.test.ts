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

// The touch watch on the conversation, as the timeline holds it: a finger comes down, scrolls and lifts.
const box = () => new EventTarget() as unknown as HTMLElement;
const touch = (el: HTMLElement, type: 'touchstart' | 'touchend', onScreen: number) =>
  el.dispatchEvent(Object.assign(new Event(type), { changedTouches: [{ identifier: 1, target: el }], touches: Array.from({ length: onScreen }) }));

describe('streamed words on a phone', () => {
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

  async function streaming() {
    const store = await import('../src/lib/store');
    const hands = await import('../src/lib/hands');
    await store.actions.boot();
    mock.scoped!.onSync({ kind: 'ready', resumed: false, cursor: 'c-1' });
    await vi.advanceTimersByTimeAsync(0);
    mock.scoped!.onBatch([
      { type: 'turn.start', sessionId: 's1', turn: 't1', time: 10 },
      { type: 'stream.start', sessionId: 's1', messageId: 'a1', model: 'm1', time: 11 },
    ]);
    let at = 0;
    const say = (delta: string) => {
      mock.scoped!.onBatch([{ type: 'stream.text', sessionId: 's1', messageId: 'a1', index: 0, delta, at }]);
      at += delta.length;
    };
    const text = () => store.getState().drafts.get('a1')?.parts.get(0)?.text;
    let renders = 0;
    store.onState(() => void renders++);
    return { store, hands, say, text, renders: () => renders };
  }

  it('draws the first words at once and then no more often than the cadence, never every 16 ms', async () => {
    const { store, say, text, renders } = await streaming();
    expect(store.streamCadenceMs()).toBeGreaterThanOrEqual(50);
    say('A');
    await vi.advanceTimersByTimeAsync(0);
    expect(text()).toBe('A');
    // A token every 8 ms for a second: about one draw per cadence, a quarter of a 16 ms cadence's.
    const before = renders();
    for (let i = 0; i < 125; i++) {
      say('b');
      await vi.advanceTimersByTimeAsync(8);
    }
    await vi.advanceTimersByTimeAsync(store.streamCadenceMs());
    expect(text()).toBe('A' + 'b'.repeat(125));
    const draws = renders() - before;
    expect(draws).toBeLessThanOrEqual(Math.ceil(1000 / store.streamCadenceMs()) + 1);
    expect(draws).toBeLessThan(1000 / 16 / 2);
  });

  it('holds the draws back under a finger and draws the moment the conversation rests', async () => {
    const { store, hands, say, text } = await streaming();
    say('Hi');
    await vi.advanceTimersByTimeAsync(0);
    expect(text()).toBe('Hi');

    const el = box();
    const release = hands.holdHands(el);
    touch(el, 'touchstart', 1);
    say(' there');
    await vi.advanceTimersByTimeAsync(store.streamCadenceMs());
    expect(text()).toBe('Hi');
    // Still drawn while the finger stays, only less often.
    await vi.advanceTimersByTimeAsync(store.STREAM_TOUCH_HOLD_MS - store.streamCadenceMs());
    expect(text()).toBe('Hi there');

    say(', friend');
    await vi.advanceTimersByTimeAsync(store.streamCadenceMs() + 10);
    expect(text()).toBe('Hi there');
    // A tap's lift is a rest: what waited is drawn now, not at the end of the hold.
    touch(el, 'touchend', 0);
    expect(text()).toBe('Hi there, friend');
    expect(hands.anyHandsOn()).toBe(false);

    // At rest the cadence is the usual one again.
    say('!');
    await vi.advanceTimersByTimeAsync(store.streamCadenceMs());
    expect(text()).toBe('Hi there, friend!');
    release();
  });
});
