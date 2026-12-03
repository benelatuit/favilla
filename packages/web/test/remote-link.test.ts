import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The phone's sealed channel without a computer: a socket the test plays the other end of, a key store in memory, and
// a channel whose sealing is the identity and whose opening takes as long as each frame says.
const h = vi.hoisted(() => ({ refuse: false }));

vi.mock('@favilla/core/remote/e2e', async (original) => {
  const real = await original<typeof import('@favilla/core/remote/e2e')>();
  const channel = {
    seal: async (text: string) => text,
    open: (frame: string) => {
      const f = JSON.parse(frame) as { ms?: number; m: unknown };
      return new Promise<string>((resolve) => setTimeout(() => resolve(JSON.stringify(f.m)), f.ms ?? 0));
    },
  };
  return {
    ...real,
    hasWebCrypto: true,
    usePrimitives: () => {},
    newPhoneKey: async () => ({ publicKey: { raw: new Uint8Array(65) }, privateKey: {} }),
    phoneHello: async () => ({
      hello: 'hello',
      finish: async (w: string) => {
        if (h.refuse || w !== 'welcome') throw new Error('refused');
        return channel;
      },
    }),
  };
});

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(text: string) {
    this.sent.push(text);
  }
  /** A dead socket says nothing when told to close: the page must not wait for it. */
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  recv(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  /** A sealed message, opened after `ms`. */
  data(m: unknown, ms = 0) {
    this.recv({ t: 'data', d: JSON.stringify({ ms, m }) });
  }
  pings() {
    return this.sent.filter((s) => s === '{"t":"ping"}').length;
  }
  /** What the page sent over the channel, opened. */
  messages(): Array<Record<string, unknown>> {
    return this.sent.flatMap((s) => {
      const f = JSON.parse(s) as { t: string; d?: string };
      return f.t === 'data' && f.d && f.d !== 'hello' ? [JSON.parse(f.d) as Record<string, unknown>] : [];
    });
  }
}

function memoryStore(seed: Record<string, unknown>) {
  const data = new Map(Object.entries(seed));
  const ask = (value: () => unknown) => {
    const r: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
    queueMicrotask(() => {
      r.result = value();
      r.onsuccess?.();
    });
    return r;
  };
  const handle = {
    transaction: () => {
      const t: { oncomplete?: () => void; onerror?: () => void; objectStore: () => unknown } = {
        objectStore: () => ({
          get: (k: string) => ask(() => data.get(k)),
          put: (v: unknown, k: string) => {
            data.set(k, v);
            queueMicrotask(() => t.oncomplete?.());
          },
        }),
      };
      return t;
    },
  };
  return { open: () => ask(() => handle) };
}

/** Lets every promise in reach settle (the key store answers a few promises deep) without moving the clock. */
const flush = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
};
let doc: EventTarget & { visibilityState: string; querySelector: () => null };
let win: EventTarget;

async function load() {
  const mod = await import('../src/lib/remote');
  return mod;
}

/** Starts the page's link and plays the computer through the handshake; the other end answers pings unless told not to. */
async function opened(remote: Awaited<ReturnType<typeof load>>['remote'], { pongs = true } = {}) {
  remote.start();
  await flush();
  const ws = FakeSocket.all.at(-1)!;
  ws.open();
  await flush();
  if (pongs) ws.recv({ t: 'pong' });
  ws.recv({ t: 'data', d: 'welcome' });
  await flush();
  expect(remote.state).toBe('open');
  return ws;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  FakeSocket.all = [];
  h.refuse = false;
  doc = Object.assign(new EventTarget(), { visibilityState: 'visible', querySelector: () => null });
  win = new EventTarget();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('indexedDB', memoryStore({ pairing: { pc: 'pc1', kx: 'AAAA', name: 'Desk' }, keys: { publicKey: { raw: new Uint8Array(65) }, privateKey: {} } }));
  vi.stubGlobal('location', { protocol: 'https:', host: 'relay.test', hostname: 'relay.test', hash: '', pathname: '/', href: 'https://relay.test/' });
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone) Safari/605', platform: 'iPhone', maxTouchPoints: 5 });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the phone link stays alive', () => {
  it('gives up a socket that never opens after the connect timeout and dials again on the short backoff', async () => {
    const { remote, CONNECT_TIMEOUT_MS, RETRY_MIN_MS } = await load();
    remote.start();
    await flush();
    const stalled = FakeSocket.all[0];
    expect(stalled.url).toBe('wss://relay.test/ws/phone/pc1');
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1);
    expect(stalled.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stalled.closed).toBe(true);
    expect(remote.state).toBe('connecting');
    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    expect(FakeSocket.all).toHaveLength(2);
    // An opened socket whose handshake never ends is given up the same way.
    FakeSocket.all[1].open();
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
    expect(FakeSocket.all[1].closed).toBe(true);
  });

  it('kills a socket that stops answering pings and dials again at once', async () => {
    const { remote, KEEPALIVE_MS, PONG_TIMEOUT_MS } = await load();
    const ws = await opened(remote);
    const before = ws.pings();
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
    expect(ws.pings()).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(PONG_TIMEOUT_MS - 1);
    expect(ws.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.closed).toBe(true);
    expect(remote.state).toBe('connecting');
    // Dialled again on the next task (a 0 ms timer, which the fake clock runs 1 ms on when set from inside a tick).
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('keeps a socket that answers, or that carries anything else, and leaves an older server that never pongs alone', async () => {
    const { remote, KEEPALIVE_MS, PONG_TIMEOUT_MS } = await load();
    const ws = await opened(remote);
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
    ws.recv({ t: 'pong' });
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
    // Busy with traffic instead of a pong: still alive.
    ws.data({ t: 'evs', es: [] });
    await vi.advanceTimersByTimeAsync(PONG_TIMEOUT_MS);
    expect(ws.closed).toBe(false);

    vi.resetModules();
    FakeSocket.all = [];
    const older = (await load()).remote;
    const quiet = await opened(older, { pongs: false });
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 4);
    expect(quiet.pings()).toBeGreaterThan(1);
    expect(quiet.closed).toBe(false);
    expect(older.state).toBe('open');
  });

  it('dials at once on coming back to the page, with the backoff started over', async () => {
    const { remote, RETRY_MIN_MS, CONNECT_TIMEOUT_MS } = await load();
    remote.start();
    await flush();
    // Three stalled dials: the backoff has grown to 3.2 s.
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(RETRY_MIN_MS * 2 ** i);
    }
    expect(FakeSocket.all).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
    expect(FakeSocket.all[3].closed).toBe(true);
    // In the background nothing happens; back on screen it dials without waiting out the 3.2 s.
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(FakeSocket.all).toHaveLength(4);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(FakeSocket.all).toHaveLength(5);
    // The waiting retry was cancelled: no second socket when its time comes.
    await vi.advanceTimersByTimeAsync(4000);
    expect(FakeSocket.all).toHaveLength(5);
    // Its next failure waits only the shortest backoff again.
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 4000);
    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    expect(FakeSocket.all).toHaveLength(6);
  });

  it('asks an open socket at once on wake and heals a dead one within the wake deadline', async () => {
    const { remote, WAKE_IDLE_MS, WAKE_PONG_TIMEOUT_MS } = await load();
    const ws = await opened(remote);
    // Heard from just now: a wake asks nothing.
    let pings = ws.pings();
    win.dispatchEvent(new Event('pageshow'));
    expect(ws.pings()).toBe(pings);
    await vi.advanceTimersByTimeAsync(WAKE_IDLE_MS);
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(ws.pings()).toBe(pings + 1);
    ws.recv({ t: 'pong' });
    await vi.advanceTimersByTimeAsync(WAKE_PONG_TIMEOUT_MS);
    expect(ws.closed).toBe(false);

    // A new network asks at once however recent the last word, and silence ends the socket.
    pings = ws.pings();
    win.dispatchEvent(new Event('online'));
    expect(ws.pings()).toBe(pings + 1);
    await vi.advanceTimersByTimeAsync(WAKE_PONG_TIMEOUT_MS);
    expect(ws.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(FakeSocket.all).toHaveLength(2);
  });
});

describe('the phone link delivers', () => {
  it('delivers event batches in the order they came, whatever their opening and unpacking take', async () => {
    const { remote } = await load();
    const batches: unknown[][] = [];
    remote.subscribeScoped({ initialActive: null, onBatch: (es) => batches.push(es), onSync: () => {}, openPayload: () => ({ t: 'sub', scope: 1, active: null }) });
    const ws = await opened(remote);
    expect(ws.messages()[0]).toEqual({ t: 'sub', scope: 1, active: null, gz: true });

    const packed = gzipSync(Buffer.from(JSON.stringify([{ n: 1 }]))).toString('base64');
    ws.data({ t: 'evs', gz: packed }, 30);
    ws.data({ t: 'evs', es: [{ n: 2 }] }, 0);
    ws.data({ t: 'evs', es: [{ n: 3 }] }, 10);
    // Unpacking runs on the platform's own streams, outside the test's clock.
    await vi.waitFor(() => expect(batches).toHaveLength(3));
    expect(batches).toEqual([[{ n: 1 }], [{ n: 2 }], [{ n: 3 }]]);
  });

  it('unpacks gzip event batches and still takes plain ones from a computer that does not pack', async () => {
    const { remote } = await load();
    const events: unknown[] = [];
    remote.subscribe((e) => events.push(e));
    const ws = await opened(remote);
    expect(ws.messages()[0]).toEqual({ t: 'sub', gz: true });
    ws.data({ t: 'evs', gz: gzipSync(Buffer.from(JSON.stringify([{ a: 1 }, { a: 2 }]))).toString('base64') });
    ws.data({ t: 'evs', es: [{ a: 3 }] });
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
    // A packed batch that does not unpack is a broken connection: dropped, to be resumed from the cursor.
    ws.data({ t: 'evs', gz: 'bm90IGd6aXA' });
    await vi.waitFor(() => expect(ws.closed).toBe(true));
  });

  it('lets an aborted request go, from the queue before the link opens and from the waiting list after', async () => {
    const { remote } = await load();
    const early = new AbortController();
    const queued = remote.request('GET', '/sessions/a', undefined, early.signal);
    early.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    const ws = await opened(remote);
    expect(ws.messages().filter((m) => m.t === 'req')).toEqual([]);

    const late = new AbortController();
    const asked = remote.request('GET', '/sessions/b', undefined, late.signal);
    await flush();
    const req = ws.messages().find((m) => m.t === 'req')!;
    expect(req).toMatchObject({ p: '/sessions/b' });
    late.abort();
    await expect(asked).rejects.toMatchObject({ name: 'AbortError' });
    // Its answer arriving late is dropped; the next request is answered as ever.
    ws.data({ t: 'res', id: req.id, s: 200, b: { stale: true } });
    const next = remote.request('GET', '/info');
    await flush();
    const nextReq = ws.messages().filter((m) => m.t === 'req').at(-1)!;
    ws.data({ t: 'res', id: nextReq.id, s: 200, b: { ok: true } });
    await vi.advanceTimersByTimeAsync(5);
    await expect(next).resolves.toMatchObject({ s: 200, b: { ok: true } });
    // Already aborted: never queued at all.
    await expect(remote.request('GET', '/x', undefined, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });
});
