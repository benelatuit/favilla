import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/types';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-remote-'));
process.env.FAVILLA_HOME = home;
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'none/none' }));

const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const { RemoteLink } = await import('../src/remote/link');
const e2e = await import('../src/remote/e2e');
const passkey = await import('../src/remote/passkey');
const store = await import('../src/remote/store');

/** A queue a socket reads from. */
class Pipe {
  private items: (string | null)[] = [];
  private wait: ((v: string | null) => void) | null = null;
  push(v: string | null) {
    if (this.wait) {
      const w = this.wait;
      this.wait = null;
      w(v);
    } else this.items.push(v);
  }
  next(): Promise<string | null> {
    return this.items.length ? Promise.resolve(this.items.shift()!) : new Promise((r) => (this.wait = r));
  }
}

/**
 * The relay's rules in memory, as the Worker keeps them: the computer proves its id with its signing key, phones
 * get a connection id, and each side's text goes to the other wrapped as data.
 */
class Relay {
  pc: { pipe: Pipe; id?: string; nonce: string } | null = null;
  phones = new Map<string, Pipe>();
  refused = 0;
  async openPc(url: string) {
    const id = /\/ws\/pc\/([\w-]+)$/.exec(url)![1];
    const pipe = new Pipe();
    const nonce = e2e.b64(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    this.pc = { pipe, nonce };
    pipe.push(JSON.stringify({ t: 'challenge', n: nonce }));
    const relay = this;
    return {
      closeReason: '',
      sendText(text: string) {
        const f = JSON.parse(text);
        if (f.t === 'auth') {
          void (async () => {
            const pub = e2e.unb64(f.pub);
            const ok = (await e2e.pcIdOf(pub)) === id && (await e2e.verify(pub, `favilla-relay:${nonce}:${id}`, f.sig));
            if (!ok) relay.refused++;
            pipe.push(JSON.stringify(ok ? { t: 'ok' } : { t: 'refused' }));
            if (ok) relay.pc!.id = id;
          })();
        } else if (f.t === 'data') relay.phones.get(f.c)?.push(JSON.stringify({ t: 'data', d: f.d }));
        else if (f.t === 'close') {
          relay.phones.get(f.c)?.push(null);
          relay.phones.delete(f.c);
        }
      },
      next: () => pipe.next(),
      close() {
        pipe.push(null);
      },
    };
  }
  /** A phone's socket: what it sends goes to the computer as data; what comes back is read with next(). */
  phone() {
    const c = Math.random().toString(36).slice(2);
    const pipe = new Pipe();
    this.phones.set(c, pipe);
    this.pc!.pipe.push(JSON.stringify({ t: 'open', c }));
    return {
      send: (d: string) => this.pc!.pipe.push(JSON.stringify({ t: 'data', c, d })),
      next: async () => {
        const v = await pipe.next();
        return v === null ? null : (JSON.parse(v).d as string);
      },
    };
  }
}

const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

let rt: ReturnType<typeof createRuntime>;
let server: Awaited<ReturnType<typeof startServer>>;
let link: InstanceType<typeof RemoteLink>;
let publish: (e: AgentEvent) => void;
const relay = new Relay();

beforeAll(async () => {
  rt = createRuntime(project, { interactive: false });
  const subscription = vi.spyOn(rt, 'subscribe');
  server = await startServer({ runtime: rt, token: 'local-token', port: 0 });
  publish = subscription.mock.calls[0][0];
  subscription.mockRestore();
  link = new RemoteLink({ relay: 'https://relay.test', port: server.port, token: 'local-token', open: (url) => relay.openPc(url) });
  link.start();
  await until(() => link.state === 'online');
});

afterAll(async () => {
  link.stop();
  await server.close();
  rt.dispose();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A phone through the relay: hello (with a pairing code the first time), then sealed requests. */
async function phone(keys: Awaited<ReturnType<typeof e2e.newAgreementKey>>, code?: Uint8Array) {
  const k = await store.pcKeys();
  const sock = relay.phone();
  const h = await e2e.phoneHello({ phone: keys, pc: k.kxPub, code, name: 'Test phone' });
  sock.send(h.hello);
  const ch = await h.finish((await sock.next())!);
  let id = 0;
  return {
    sock,
    ch,
    async send(message: unknown) { sock.send(await ch.seal(JSON.stringify(message))); },
    async read() {
      const frame = await sock.next();
      if (!frame) throw new Error('closed');
      return JSON.parse(await ch.open(frame));
    },
    async ask(m: string, p: string, b?: unknown) {
      const my = ++id;
      sock.send(await ch.seal(JSON.stringify({ t: 'req', id: my, m, p, b })));
      for (;;) {
        const frame = await sock.next();
        if (frame === null) throw new Error('closed');
        const msg = JSON.parse(await ch.open(frame));
        if (msg.t === 'res' && msg.id === my) return msg as { s: number; b?: any };
      }
    },
  };
}

describe('remote control through a relay', () => {
  it('proves the computer to the relay, pairs a phone with a code shown here, and answers its requests', async () => {
    expect(link.state).toBe('online');
    expect(relay.refused).toBe(0);
    const keys = await e2e.newAgreementKey();
    const { code } = store.newPairingCode();
    const p = await phone(keys, code);
    const info = await p.ask('GET', '/info');
    expect(info.s).toBe(200);
    expect(info.b.cwd).toBe(project);
    expect(store.devices().map((d) => d.name)).toEqual(['Test phone']);
    // The same phone comes back later without a code: it is known.
    const again = await phone(keys);
    expect((await again.ask('GET', '/sessions')).s).toBe(200);
  }, 30_000);

  it('turns away a phone that is not paired, and one whose code was used already', async () => {
    const k = await store.pcKeys();
    const stranger = relay.phone();
    const h = await e2e.phoneHello({ phone: await e2e.newAgreementKey(), pc: k.kxPub, name: 'Stranger' });
    stranger.send(h.hello);
    await expect(h.finish((await stranger.next())!)).rejects.toThrow(/not paired/);
    const { code } = store.newPairingCode();
    await phone(await e2e.newAgreementKey(), code);
    const late = relay.phone();
    const h2 = await e2e.phoneHello({ phone: await e2e.newAgreementKey(), pc: k.kxPub, code });
    late.send(h2.hello);
    await expect(h2.finish((await late.next())!)).rejects.toThrow(/not paired/);
  }, 30_000);

  it('keeps what belongs to the computer on the computer, and drops a phone that replays a message', async () => {
    const { code } = store.newPairingCode();
    const p = await phone(await e2e.newAgreementKey(), code);
    expect((await p.ask('POST', '/storage/recovery-key', {})).s).toBe(403);
    expect((await p.ask('POST', '/remote/pair', {})).s).toBe(403);
    // Paths that resolve to those are checked as resolved.
    for (const sly of ['/x/../remote/pair', '/x/%2e%2e/storage/recovery-key', '/x\\..\\remote/pair']) expect((await p.ask('POST', sly, {})).s, sly).toBe(403);
    // A sealed request sent twice: the second is refused and the phone is cut off.
    const frame = await p.ch.seal(JSON.stringify({ t: 'req', id: 99, m: 'GET', p: '/info' }));
    p.sock.send(frame);
    let got: string | null;
    do got = await p.sock.next();
    while (got !== null && JSON.parse(await p.ch.open(got)).id !== 99);
    p.sock.send(frame);
    expect(await p.sock.next()).toBeNull();
  }, 30_000);

  it('reassembles a completed request and cancels its expiry', async () => {
    const { code } = store.newPairingCode();
    const p = await phone(await e2e.newAgreementKey(), code);
    const request = JSON.stringify({ t: 'req', id: 42, m: 'GET', p: '/info' });
    const chunks = [request.slice(0, 12), request.slice(12)];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const i of [1, 0]) {
        p.sock.send(await p.ch.seal(JSON.stringify({ t: 'part', k: 'request', i, of: 2, s: chunks[i] })));
      }
      const answer = JSON.parse(await p.ch.open((await p.sock.next())!));
      expect(answer).toMatchObject({ t: 'res', id: 42, s: 200, b: { cwd: project } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await p.ask('GET', '/info')).s).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an incomplete message after it stops arriving on a still-open link', async () => {
    const { code } = store.newPairingCode();
    const p = await phone(await e2e.newAgreementKey(), code);
    const first = await p.ch.seal(JSON.stringify({ t: 'part', k: 'incomplete', i: 0, of: 2, s: '{' }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    try {
      p.sock.send(first);
      await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(expect.any(Function), 30_000), { timeout: 1200 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await p.sock.next()).toBeNull();
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cuts off a phone forgotten in the settings, then and on its next try', async () => {
    const keys = await e2e.newAgreementKey();
    const { code } = store.newPairingCode();
    await phone(keys, code);
    const mine = e2e.b64(await e2e.rawPublic(keys.publicKey));
    const d = store.devices().find((x) => x.pub === mine)!;
    store.forgetDevice(d.id);
    const k = await store.pcKeys();
    const sock = relay.phone();
    const h = await e2e.phoneHello({ phone: keys, pc: k.kxPub });
    sock.send(h.hello);
    await expect(h.finish((await sock.next())!)).rejects.toThrow(/not paired/);
  }, 30_000);

  it('flushes controls immediately, idle pieces at 4 ms, and continuous pieces at 36 ms in order', async () => {
    const p = await phone(await e2e.newAgreementKey(), store.newPairingCode().code);
    const opened = deferred<void>();
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream({ start(c) { feed = c; } }));
    const get = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => { opened.resolve(); return response; });
    const emit = (...events: unknown[]) => feed.enqueue(Buffer.from(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')));
    try {
      await p.send({ t: 'sub' });
      await opened.promise;
      expect(String(get.mock.calls[0][0])).toBe(`http://127.0.0.1:${server.port}/api/events`);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      // No fake time passes until the phone has decrypted each control. An old 100 ms timer would never deliver it.
      for (const type of ['turn.start', 'status', 'message.added']) {
        emit({ type });
        expect(await p.read()).toEqual({ t: 'evs', es: [{ type }] });
      }
      const tick = async (ms: number) => {
        await new Promise<void>(r => setImmediate(r)); // drain the SSE reader before advancing its timer
        await vi.advanceTimersByTimeAsync(ms);
      };
      const text = { type: 'stream.text', sessionId: 'a', messageId: 'm', index: 0, at: 0, delta: '🙂' };
      emit(text);
      await tick(4);
      expect(await p.read()).toEqual({ t: 'evs', es: [text] });
      const thought = { ...text, type: 'stream.reasoning', index: 1 };
      const tool = { ...text, type: 'stream.tool', index: 2, id: 'call', name: 'read' };
      const progress = { type: 'tool.progress', sessionId: 'a', callId: 'call', offset: 9, chunk: '🙂' };
      const child = { type: 'subagent', sessionId: 'parent', callId: 'child', agentType: 'worker', event: text };
      emit(text, thought, { ...text, at: 2, delta: '字' }, { ...thought, at: 2, delta: '\n' },
        tool, { ...tool, at: 2, id: undefined, name: 'reader', delta: '"' },
        progress, { ...progress, offset: 11, chunk: '!' }, { ...progress, offset: 15 },
        child, { ...child, event: { ...text, at: 2, delta: 'x' } }, { ...child, callId: 'other' });
      await tick(35);
      const last = { ...text, sessionId: 'new' };
      emit(last);
      await tick(1);
      expect(await p.read()).toEqual({ t: 'evs', es: [
        { ...text, delta: '🙂字' }, { ...thought, delta: '🙂\n' }, { ...tool, name: 'reader', delta: '🙂"' },
        { ...progress, chunk: '🙂!' }, { ...progress, offset: 15 },
        { ...child, event: { ...text, delta: '🙂x' } }, { ...child, callId: 'other' }, last,
      ] });
      await tick(40);
      emit(text);
      await tick(4);
      expect(await p.read()).toEqual({ t: 'evs', es: [text] });
      const displaced = { ...text, at: 8 };
      const b = { ...text, sessionId: 'b' };
      const display = { ...progress, offset: undefined, display: { label: 'working' } };
      emit(text, displaced, b, thought, text, { type: 'tool.start' }, text, { type: 'message.added' }, display, text, { type: 'turn.end' });
      for (const es of [[text, displaced, b, thought, text, { type: 'tool.start' }], [text, { type: 'message.added' }], [display], [text, { type: 'turn.end' }]]) {
        expect(await p.read()).toEqual({ t: 'evs', es });
      }
      const reusedIndex = { ...thought, index: 0 };
      const continuation = { ...text, at: 2, delta: 'x' };
      emit(text, reusedIndex, continuation, { type: 'turn.end' });
      expect(await p.read()).toEqual({ t: 'evs', es: [text, reusedIndex, continuation, { type: 'turn.end' }] });
    } finally {
      vi.useRealTimers();
      feed.close();
      get.mockRestore();
    }
  });

  it('negotiates event gzip anew on each subscription and preserves replay cursors and order', async () => {
    const p = await phone(await e2e.newAgreementKey(), store.newPairingCode().code);
    const get = vi.spyOn(globalThis, 'fetch');
    const event = { type: 'status', detail: '字' };
    const plain = { t: 'evs', es: [event], cursor: 'seq.1' };
    event.detail += ' '.repeat(4_096 - Buffer.byteLength(JSON.stringify(plain)));
    try {
      for (const sub of [{ scope: 1, gz: true }, {}, { gz: true }]) {
        let feed!: ReadableStreamDefaultController<Uint8Array>;
        get.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { feed = c; } })));
        await p.send({ t: 'sub', ...sub });
        const large = { ...event, detail: event.detail + ' '.repeat(32) };
        feed.enqueue(Buffer.from(`id: seq.1\ndata: ${JSON.stringify(event)}\n\nid: seq.2\ndata: ${JSON.stringify(large)}\n\n`));
        expect(await p.read()).toEqual({ t: 'evs', es: [event], ...(sub.scope ? { cursor: 'seq.1' } : {}) });
        const msg = await p.read();
        if (sub.gz) {
          expect(msg).toEqual({ t: 'evs', gz: expect.any(String), ...(sub.scope ? { cursor: 'seq.2' } : {}) });
          expect(gunzipSync(Buffer.from(msg.gz, 'base64'))).toEqual(Buffer.from(JSON.stringify([large])));
        } else {
          expect(msg).toEqual({ t: 'evs', es: [large] });
        }
      }
      await p.send({ t: 'unsub' });
    } finally { get.mockRestore(); }
  });

  it('follows a session on the real server, then replays the journal up to ready on a fresh encrypted connection', async () => {
    const keys = await e2e.newAgreementKey();
    const p = await phone(keys, store.newPairingCode().code);
    await p.send({ t: 'follow', scope: 0, active: null }); // no window yet: a 404 must not disconnect the phone
    await p.send({ t: 'sub', scope: 0, active: 'a&after=fake' });
    expect(await p.read()).toEqual({ t: 'sync', kind: 'replay' });
    const ready = await p.read();
    expect(ready).toEqual({ t: 'sync', kind: 'ready', cursor: expect.any(String), resumed: false });
    const text = { type: 'stream.text' as const, sessionId: 'a&after=fake', messageId: 'm', index: 0, at: 0, delta: 'shown' };
    const other = { ...text, sessionId: 'b' };
    const status = { type: 'status' as const, sessionId: 'b', status: 'idle' as const };
    publish(other); publish(text); publish(status);
    expect(await p.read()).toEqual({ t: 'evs', es: [text, status], cursor: expect.any(String) });
    await p.send({ t: 'follow', scope: 1, active: 'b' });
    expect(await p.read()).toEqual({ t: 'sync', kind: 'draft', version: 1, session: 'b', draft: null });
    publish(text); publish(other); publish(status);
    expect(await p.read()).toEqual({ t: 'evs', es: [other, status], cursor: expect.any(String) });
    await p.send({ t: 'follow', scope: 2, active: null });
    expect(await p.read()).toEqual({ t: 'sync', kind: 'draft', version: 2, session: null, draft: null });
    publish(status);
    const { cursor } = await p.read();
    await p.send({ t: 'unsub' });
    const missed = { type: 'stream.tool' as const, sessionId: 'b', messageId: 'm', id: 'id', name: 'tool', at: 0, index: 0, delta: '汉' };
    publish(missed); publish({ ...missed, at: 1, delta: '🙂' }); publish(text);
    const again = await phone(keys);
    await again.send({ t: 'sub', scope: 2, active: null, after: cursor });
    expect(await again.read()).toEqual({ t: 'sync', kind: 'replay' });
    const replay = await again.read();
    expect(replay).toEqual({ t: 'evs', es: [{ ...missed, delta: '汉🙂' }], cursor: expect.any(String) });
    const resumed = await again.read();
    expect(resumed).toEqual({ t: 'sync', kind: 'ready', resumed: true, cursor: expect.any(String) });
    expect(replay.cursor).not.toBe(cursor);
    expect(resumed.cursor).not.toBe(replay.cursor); // watermark includes the filtered background text
    await again.send({ t: 'unsub' });
  });

  it('answers an interactive RPC while a slower request is still waiting on loopback', async () => {
    const p = await phone(await e2e.newAgreementKey(), store.newPairingCode().code);
    const started = deferred<void>();
    const slow = deferred<Response>();
    const get = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => { started.resolve(); return slow.promise; });
    try {
      await p.send({ t: 'req', id: 41, p: '/slow' });
      await started.promise;
      await p.send({ t: 'req', id: 42, p: '/info' });
      expect(await p.read()).toMatchObject({ t: 'res', id: 42, s: 200 });
      slow.resolve(Response.json('done'));
      expect(await p.read()).toEqual({ t: 'res', id: 41, s: 200, b: 'done' });
    } finally {
      slow.resolve(Response.json(null));
      get.mockRestore();
    }
  });

  it('allows a reply between encrypted parts but never lets ready overtake the replayed event', async () => {
    const p = await phone(await e2e.newAgreementKey(), store.newPairingCode().code);
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream({ start(c) { feed = c; } }));
    const slow = deferred<Response>();
    const started = deferred<void>();
    const get = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
      .mockImplementationOnce(() => { started.resolve(); return slow.promise; });
    const resume = deferred<void>();
    const immediate = setImmediate;
    const yields = vi.spyOn(globalThis, 'setImmediate');
    try {
      await p.send({ t: 'sub', scope: 1, active: 'a' });
      feed.enqueue(Buffer.from('event: replay\r'));
      feed.enqueue(Buffer.from('\ndata: {}\r\n\r\n'));
      expect(await p.read()).toEqual({ t: 'sync', kind: 'replay' });
      await p.send({ t: 'req', id: 9, p: '/slow' });
      await started.promise;
      // Hold only the multipart writer at its first yield; the independent RPC must still make progress.
      yields.mockImplementationOnce((fn, ...args) => immediate(() => { void resume.promise.then(() => fn(...args)); }));
      const event = { type: 'stream.text', sessionId: 'a', messageId: 'm', index: 0, delta: '🙂'.repeat(270_000) };
      const bytes = Buffer.from(`id: old.1\r\ndata: ${JSON.stringify(event)}\r\n\r\nid: old.2\r\nevent: ready\r\ndata: {"resumed":true}\r\n\r\n`);
      const split = bytes.indexOf('🙂') + 1;
      feed.enqueue(bytes.subarray(0, split));
      feed.enqueue(bytes.subarray(split));
      const first = await p.read();
      expect(first).toMatchObject({ t: 'part', i: 0, of: 2 });
      slow.resolve(Response.json('interactive'));
      expect(await p.read()).toEqual({ t: 'res', id: 9, s: 200, b: 'interactive' });
      resume.resolve();
      const last = await p.read();
      expect(last).toMatchObject({ t: 'part', k: first.k, i: 1, of: 2 });
      expect(JSON.parse(first.s + last.s)).toEqual({ t: 'evs', es: [event], cursor: 'old.1' });
      expect(await p.read()).toEqual({ t: 'sync', kind: 'ready', resumed: true, cursor: 'old.2' });
      await p.send({ t: 'unsub' });
    } finally {
      slow.resolve(Response.json(null));
      resume.resolve();
      feed.close();
      yields.mockRestore();
      get.mockRestore();
    }
  });
});

describe('one direction of a connection', () => {
  it('seals in the order asked and opens each frame once, however many are under way', async () => {
    const pcKeys = await e2e.newAgreementKey();
    const phoneKeys = await e2e.newAgreementKey();
    const pcPub = await e2e.rawPublic(pcKeys.publicKey);
    const { hello, finish } = await e2e.phoneHello({ phone: phoneKeys, pc: pcPub });
    const { welcome, channel: pc } = await e2e.pcWelcome({ pc: pcKeys, hello: e2e.readHello(hello)! });
    const phoneSide = await finish(welcome);
    // A long message and short ones sealed together come out, and so go out, in the order they were asked for: the
    // short ones had been ready first and sent first, and the long one was then refused as a replay.
    const done: number[] = [];
    const frames = await Promise.all(['x'.repeat(2_000_000), 'a', 'b', 'c'].map((t, i) => phoneSide.seal(t).then((f) => (done.push(i), f))));
    expect(done).toEqual([0, 1, 2, 3]);
    expect(frames.map((f) => JSON.parse(f).n)).toEqual([0, 1, 2, 3]);
    const opened = await Promise.all(frames.map((f) => pc.open(f)));
    expect(opened.slice(1)).toEqual(['a', 'b', 'c']);
    // The same frame twice at once: one opens, the other is refused.
    const again = await phoneSide.seal('once');
    const both = await Promise.allSettled([pc.open(again), pc.open(again)]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
});

describe('device-level Passkey authentication across browsers', () => {
  async function makePasskeyAssertion(opts: {
    signingKey: Awaited<ReturnType<typeof e2e.newSigningKey>>['privateKey'];
    credId: string;
    rpId: string;
    origin: string;
    phonePub: Uint8Array;
    ephPub: Uint8Array;
    ts?: number;
    signCount?: number;
    flags?: number;
  }) {
    const ts = opts.ts ?? Math.floor(Date.now() / 1000);
    const challenge = await passkey.passkeyAuthChallenge(opts.phonePub, opts.ephPub, ts);
    const clientData = new TextEncoder().encode(
      JSON.stringify({ type: 'webauthn.get', challenge: e2e.b64(challenge), origin: opts.origin, crossOrigin: false }),
    );
    const rpHash = await e2e.sha256(new TextEncoder().encode(opts.rpId));
    const authData = new Uint8Array(37);
    authData.set(rpHash, 0);
    authData[32] = opts.flags ?? 0x05; // UP + UV
    new DataView(authData.buffer).setUint32(33, opts.signCount ?? 0, false);
    const cdHash = await e2e.sha256(clientData);
    const signed = new Uint8Array(authData.length + cdHash.length);
    signed.set(authData, 0);
    signed.set(cdHash, authData.length);
    const sig64 = new Uint8Array(await globalThis.crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, opts.signingKey, signed));
    const der = passkey.p1363ToDer(sig64);
    return {
      id: opts.credId,
      authData: e2e.b64(authData),
      clientData: e2e.b64(clientData),
      sig: e2e.b64(der),
      ts,
    };
  }

  it('packs and unpacks (pcId, compressed P-256 kxPub) in a 56-byte userHandle', async () => {
    const k = await store.pcKeys();
    const handle = passkey.encodePasskeyHandle(k.id, k.kxPub);
    expect(handle.length).toBe(56);
    const decoded = passkey.decodePasskeyHandle(handle);
    expect(decoded).not.toBeNull();
    expect(decoded!.pc).toBe(k.id);
    expect(e2e.b64(decoded!.kx)).toBe(e2e.b64(k.kxPub));
    // Reject bad version or corrupted point
    const badVer = new Uint8Array(handle);
    badVer[0] = 2;
    expect(passkey.decodePasskeyHandle(badVer)).toBeNull();
  });

  it('admits a second browser on the same device via Passkey without rescanning, blocks replay, and revokes both on forget', async () => {
    const k = await store.pcKeys();
    const rpId = 'remote.example.test';
    const origin = `https://${rpId}`;
    const pkPair = await e2e.newSigningKey();
    const pkPub = await e2e.rawPublic(pkPair.publicKey);
    const credId = e2e.b64(globalThis.crypto.getRandomValues(new Uint8Array(24)));

    // 1. Browser A (Safari) pairs once via QR code + registers the OS Passkey
    const safariKeys = await e2e.newAgreementKey();
    const { code } = store.newPairingCode();
    const sockA = relay.phone();
    const hA = await e2e.phoneHello({
      phone: safariKeys,
      pc: k.kxPub,
      code,
      name: 'iPhone',
      browser: 'Safari',
      passkeyReg: { id: credId, pub: e2e.b64(pkPub), rpId, origin },
    });
    sockA.send(hA.hello);
    const chA = await hA.finish((await sockA.next())!);
    expect(chA).toBeTruthy();

    const safariPubB64 = e2e.b64(await e2e.rawPublic(safariKeys.publicKey));
    const dev1 = store.devices().find((d) => d.pub === safariPubB64)!;
    expect(dev1.name).toBe('iPhone');
    expect(dev1.passkey?.id).toBe(credId);
    expect(dev1.browsers?.map((b) => b.label)).toEqual(['Safari']);

    // 2. Browser B (Chrome, brand new IndexedDB + different ECDH keypair) authenticates via OS Passkey ONLY
    const chromeKeys = await e2e.newAgreementKey();
    const chromePub = await e2e.rawPublic(chromeKeys.publicKey);
    const chromeEph = await e2e.newAgreementKey();
    const chromeEphPub = await e2e.rawPublic(chromeEph.publicKey);
    const assertion = await makePasskeyAssertion({
      signingKey: pkPair.privateKey,
      credId,
      rpId,
      origin,
      phonePub: chromePub,
      ephPub: chromeEphPub,
      signCount: 0, // Apple iCloud Keychain synced passkeys emit signCount = 0
    });

    const sockB = relay.phone();
    const hB = await e2e.phoneHello({
      phone: chromeKeys,
      pc: k.kxPub,
      eph: chromeEph,
      name: 'iPhone',
      browser: 'Chrome',
      passkeyAuth: assertion,
    });
    sockB.send(hB.hello);
    const chB = await hB.finish((await sockB.next())!);
    expect(chB).toBeTruthy();

    // Still ONE Device entry on the PC, now listing both Safari & Chrome
    const sameDevices = store.devices().filter((d) => d.passkey?.id === credId);
    expect(sameDevices).toHaveLength(1);
    expect(sameDevices[0].browsers?.map((b) => b.label).sort()).toEqual(['Chrome', 'Safari']);

    // 3. Replaying the exact same Passkey assertion from a third browser MUST be refused
    const replaySock = relay.phone();
    const attackerKeys = await e2e.newAgreementKey();
    const hReplay = await e2e.phoneHello({
      phone: attackerKeys,
      pc: k.kxPub,
      eph: chromeEph,
      passkeyAuth: assertion,
    });
    replaySock.send(hReplay.hello);
    await expect(hReplay.finish((await replaySock.next())!)).rejects.toThrow(/not paired/);

    // 4. Expired timestamp or wrong origin MUST be refused
    const badOriginKeys = await e2e.newAgreementKey();
    const badOriginEph = await e2e.newAgreementKey();
    const badAssertion = await makePasskeyAssertion({
      signingKey: pkPair.privateKey,
      credId,
      rpId,
      origin: 'https://evil.example.test',
      phonePub: await e2e.rawPublic(badOriginKeys.publicKey),
      ephPub: await e2e.rawPublic(badOriginEph.publicKey),
    });
    const sockBad = relay.phone();
    const hBad = await e2e.phoneHello({ phone: badOriginKeys, pc: k.kxPub, eph: badOriginEph, passkeyAuth: badAssertion });
    sockBad.send(hBad.hello);
    await expect(hBad.finish((await sockBad.next())!)).rejects.toThrow(/not paired/);

    // 5. Chrome now reconnects directly with its bound key (no Passkey prompt needed again)
    const sockB2 = relay.phone();
    const hB2 = await e2e.phoneHello({ phone: chromeKeys, pc: k.kxPub, name: 'iPhone', browser: 'Chrome' });
    sockB2.send(hB2.hello);
    await expect(hB2.finish((await sockB2.next())!)).resolves.toBeTruthy();

    // 6. Forgetting the ONE device cuts off BOTH Safari and Chrome and rejects future Passkey assertions
    store.forgetDevice(dev1.id);
    link.dropDevice(dev1.id);
    expect(await sockA.next()).toBeNull();
    expect(await sockB2.next()).toBeNull();

    const afterKeys = await e2e.newAgreementKey();
    const afterEph = await e2e.newAgreementKey();
    const afterAssertion = await makePasskeyAssertion({
      signingKey: pkPair.privateKey,
      credId,
      rpId,
      origin,
      phonePub: await e2e.rawPublic(afterKeys.publicKey),
      ephPub: await e2e.rawPublic(afterEph.publicKey),
    });
    const sockAfter = relay.phone();
    const hAfter = await e2e.phoneHello({ phone: afterKeys, pc: k.kxPub, eph: afterEph, passkeyAuth: afterAssertion });
    sockAfter.send(hAfter.hello);
    await expect(hAfter.finish((await sockAfter.next())!)).rejects.toThrow(/not paired/);
  }, 30_000);
});
