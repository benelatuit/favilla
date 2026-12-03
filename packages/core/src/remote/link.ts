import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { WsConnection } from '../net/ws';
import { readSse } from '../net/http';
import { debug } from '../util/log';
import { pcWelcome, readHello, sign, type Channel } from './e2e';
import { admit, pcKeys, type Device } from './store';
import { RemoteParts } from './parts';

/**
 * This computer's end of remote control: one connection out to the relay (through the proxy Favilla already uses, so
 * it works wherever the computer can reach the internet), on which paired phones reach the local server, and phones
 * on the same network that connect directly (lan.ts). Each phone runs its own end-to-end handshake (e2e.ts); the
 * relay only forwards what neither side can read, and a direct phone is held to the same handshake.
 *
 * What a phone may do is what the window may do, less a few things that stay on the computer: pairing new devices,
 * the recovery key, signing in to accounts and opening windows on this screen.
 */
export type LinkState = 'off' | 'connecting' | 'online' | 'error';

/** Requests a phone may not make: they belong to someone at this computer. */
const ONLY_HERE = [/^\/remote(\/|\?|$)/, /^\/storage\/(recovery-key|import-key)/, /^\/reveal/, /^\/pick-folder/, /^\/browser\/open/, /^\/auth\//];
/** Above this a message goes in parts: the relay takes at most about a megabyte at a time. */
const PART = 512 * 1024;
const gzipJson = promisify(gzip);
const GZIP_BYTES = 4_096;
const BACKOFF = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

type Scope = { scope: number; active?: string | null; after?: string | null };
type Delta = { type: 'stream.text' | 'stream.reasoning' | 'stream.tool'; sessionId: string; messageId: string; index: number; delta: string; at?: number; id?: string; name?: string };
type Progress = { type: 'tool.progress'; sessionId: string; callId: string; chunk: string; offset: number };
type Inner = Delta | Progress;
type Piece = Inner | { type: 'subagent'; sessionId: string; callId: string; agentType?: string; event: Inner };

function innerPiece(e: Record<string, unknown>): boolean {
  if (typeof e.sessionId !== 'string') return false;
  // Older tool progress has no offset; a display update also has meaning apart from its text.
  if (e.type === 'tool.progress') return typeof e.callId === 'string' && typeof e.chunk === 'string' && Number.isSafeInteger(e.offset) && e.display === undefined;
  return (e.type === 'stream.text' || e.type === 'stream.reasoning' || e.type === 'stream.tool')
    && typeof e.delta === 'string' && typeof e.messageId === 'string' && Number.isSafeInteger(e.index);
}

function isPiece(value: unknown): value is Piece {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return e.type === 'subagent'
    ? typeof e.sessionId === 'string' && typeof e.callId === 'string' && !!e.event && typeof e.event === 'object' && innerPiece(e.event as Record<string, unknown>)
    : innerPiece(e);
}

/** The caller supplies the last open piece for this slot. Preserve discontinuities even in the same slot. */
function merge(prev: Piece, next: Piece): boolean {
  if (prev.type !== next.type || prev.sessionId !== next.sessionId) return false;
  if (prev.type === 'subagent' && next.type === 'subagent') return prev.callId === next.callId && prev.agentType === next.agentType && merge(prev.event, next.event);
  if (prev.type === 'tool.progress' && next.type === 'tool.progress') {
    if (prev.callId !== next.callId || prev.offset + prev.chunk.length !== next.offset) return false;
    prev.chunk += next.chunk;
    return true;
  }
  if (!('delta' in prev && 'delta' in next) || prev.messageId !== next.messageId || prev.index !== next.index) return false;
  if (prev.at === undefined ? next.at !== undefined : prev.at + prev.delta.length !== next.at) return false;
  if (prev.type === 'stream.tool') {
    // An empty name/id can mean “keep the one already shown”. Do not hide that earlier update.
    if ((prev.id && next.id === '') || (prev.name && next.name === '')) return false;
    prev.id = next.id ?? prev.id;
    prev.name = next.name ?? prev.name;
  }
  prev.delta += next.delta;
  return true;
}

/** Text and reasoning of different indices in the same message accumulate independently. Nothing else commutes. */
function prose(piece: Piece | undefined): Delta | undefined {
  const e = piece?.type === 'subagent' ? piece.event : piece;
  return e?.type === 'stream.text' || e?.type === 'stream.reasoning' ? e : undefined;
}

function sameOwner(a: Piece, b: Piece): boolean {
  if (a.type === 'subagent' && b.type === 'subagent') return a.sessionId === b.sessionId && a.callId === b.callId && a.agentType === b.agentType;
  return a.type !== 'subagent' && b.type !== 'subagent';
}

// The provider SSE reader omits id. Window replay needs the journal cursor alongside event/data.
async function* windowSse(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '', event = '', id = '', data: string[] = [];
  let ended = false;
  const onAbort = () => void reader.cancel().catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true });
  const pushLine = (raw: string) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line) {
      if (!data.length) {
        event = id = '';
        return null;
      }
      const frame = { event, id, data: data.join('\n') };
      event = id = '';
      data = [];
      return frame;
    }
    const i = line.indexOf(':');
    const field = i < 0 ? line : line.slice(0, i);
    const value = i < 0 ? '' : line.slice(i + (line[i + 1] === ' ' ? 2 : 1));
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    else if (field === 'id' && !value.includes('\0')) id = value;
    return null;
  };
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const frame = pushLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (frame) yield frame;
      }
    }
    buf += dec.decode();
    if (!signal?.aborted && buf) {
      const frame = pushLine(buf);
      if (frame) yield frame;
    }
    if (!signal?.aborted && data.length) yield { event, id, data: data.join('\n') };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** The connection to the relay as the link uses it (a WebSocket; a stand-in in tests). */
export interface LinkSocket {
  sendText(text: string): void;
  next(): Promise<string | null>;
  close(code?: number): void;
  startHeartbeat?(everyMs: number, deadMs: number, onDead: () => void): void;
  closeReason?: string;
}

export interface LinkOptions {
  /** The relay's address; empty for none, when only phones on the same network connect. */
  relay: string;
  /** The local server the phones' requests go to, and its token. */
  port: number;
  token: string;
  proxy?: string | false;
  onState?: (state: LinkState, error?: string) => void;
  /** How to reach the relay; a WebSocket through the proxy unless given. */
  open?: (url: string) => Promise<LinkSocket>;
}

/** A phone connected directly over the local network: its socket, as the link uses it. */
export interface LocalPeer {
  send(d: string): void;
  close(): void;
}

interface Phone {
  /** Set for a phone on the local network; a relay phone is reached through the relay's connection. */
  local?: LocalPeer;
  device?: Device;
  channel?: Channel;
  windowId: string;
  events?: { stop: AbortController; opening: Promise<Response> };
  eventWrites: Promise<void>;
  allowGzip: boolean;
  /** Parts of a long message being put back together. */
  parts: RemoteParts;
}

export class RemoteLink {
  state: LinkState = 'off';
  error: string | undefined;
  private conn: LinkSocket | null = null;
  private stopped = true;
  private tries = 0;
  private phones = new Map<string, Phone>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly o: LinkOptions) {}

  get relay(): string {
    return this.o.relay;
  }

  /** A phone forgotten in the settings is cut off at once, not at its next connection. */
  dropDevice(id: string): void {
    for (const [c, p] of this.phones) if (p.device?.id === id) this.drop(c, true);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.o.relay) void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const [c, p] of [...this.phones]) this.drop(c, !!p.local);
    this.conn?.close(1000);
    this.conn = null;
    this.set('off');
  }

  /** A phone that connected directly: what it sends goes to `data`, and `closed` when its socket goes. */
  attachLocal(peer: LocalPeer): { data(d: string): void; closed(): void } {
    if (this.stopped) {
      peer.close();
      return { data: () => {}, closed: () => {} };
    }
    const c = `lan-${crypto.randomUUID()}`;
    const phone = this.addPhone(c, peer);
    return {
      data: (d) => {
        if (this.phones.get(c) === phone) void this.fromPhone(c, phone, d).catch((e) => this.fail(c, phone, e));
      },
      closed: () => {
        if (this.phones.get(c) === phone) this.drop(c, false);
      },
    };
  }

  /** Phones connected right now, by device id. */
  connected(): string[] {
    return [...this.phones.values()].map((p) => p.device?.id).filter((x): x is string => !!x);
  }

  private set(state: LinkState, error?: string): void {
    this.state = state;
    this.error = error;
    this.o.onState?.(state, error);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.set('connecting');
    try {
      const k = await pcKeys();
      const url = `${this.o.relay.replace(/^http/, 'ws').replace(/\/+$/, '')}/ws/pc/${k.id}`;
      const conn: LinkSocket = this.o.open ? await this.o.open(url) : await WsConnection.open(url, { headers: { 'User-Agent': 'Favilla' }, proxy: this.o.proxy, timeoutMs: 20_000 });
      this.conn = conn;
      conn.startHeartbeat?.(20_000, 50_000, () => conn.close(1001));
      for (;;) {
        const text = await conn.next();
        if (text === null) break;
        let f: { t?: string; n?: string; c?: string; d?: string; error?: string };
        try {
          f = JSON.parse(text);
        } catch {
          continue;
        }
        // Ids of that form are the local network's: a relay may neither speak for nor close those phones.
        if (f.c?.startsWith('lan-')) continue;
        if (f.t === 'challenge' && f.n) conn.sendText(JSON.stringify({ t: 'auth', pub: Buffer.from(k.signPub).toString('base64url'), sig: await sign(k.sign, `favilla-relay:${f.n}:${k.id}`) }));
        else if (f.t === 'ok') {
          this.tries = 0;
          this.set('online');
        } else if (f.t === 'refused') throw new Error(f.error ?? 'the relay refused this computer');
        else if (f.t === 'open' && f.c) this.addPhone(f.c);
        else if (f.t === 'close' && f.c) this.drop(f.c, false);
        else if (f.t === 'data' && f.c && typeof f.d === 'string') {
          const phone = this.phones.get(f.c) ?? this.addPhone(f.c);
          void this.fromPhone(f.c, phone, f.d).catch((e) => this.fail(f.c!, phone, e));
        }
      }
      throw new Error(conn.closeReason || 'the relay closed the connection');
    } catch (e) {
      this.conn = null;
      // The relay's phones went with it; those on the local network did not.
      for (const [c, p] of [...this.phones]) if (!p.local) this.drop(c, false);
      if (this.stopped) return;
      const base = BACKOFF[Math.min(this.tries++, BACKOFF.length - 1)];
      const wait = Math.round(base * (0.85 + 0.30 * Math.random()));
      debug('remote', `link down, again in ${wait / 1000} s`, String(e));
      this.set('error', (e as Error).message);
      this.timer = setTimeout(() => void this.connect(), wait);
    }
  }

  private toPhone(c: string, d: string): void {
    const local = this.phones.get(c)?.local;
    if (local) local.send(d);
    else this.conn?.sendText(JSON.stringify({ t: 'data', c, d }));
  }

  private addPhone(c: string, local?: LocalPeer): Phone {
    this.drop(c, false);
    const phone: Phone = { local, parts: new RemoteParts(() => this.drop(c, true), 199), windowId: randomBytes(16).toString('hex'), eventWrites: Promise.resolve(), allowGzip: false };
    this.phones.set(c, phone);
    return phone;
  }

  private drop(c: string, tell: boolean): void {
    const p = this.phones.get(c);
    p?.events?.stop.abort();
    p?.parts.clear();
    this.phones.delete(c);
    if (!tell) return;
    if (p?.local) p.local.close();
    else if (!c.startsWith('lan-')) this.conn?.sendText(JSON.stringify({ t: 'close', c }));
  }

  private fail(c: string, p: Phone, e: unknown): void {
    if (this.phones.get(c) !== p) return;
    debug('remote', 'phone dropped', String(e));
    this.drop(c, true);
  }

  /** One message to a phone, sealed, in parts when it is long. */
  private send(c: string, p: Phone, message: unknown): Promise<void> {
    return this.sendRaw(c, p, JSON.stringify(message));
  }

  private async sendRaw(c: string, p: Phone, text: string): Promise<void> {
    const channel = p.channel;
    if (!channel || this.phones.get(c) !== p) return;
    const frame = async (text: string) => {
      const sealed = await channel.seal(text);
      if (this.phones.get(c) === p) this.toPhone(c, sealed);
    };
    if (text.length <= PART) return frame(text);
    const k = crypto.randomUUID();
    const of = Math.ceil(text.length / PART);
    for (let i = 0; i < of; i++) {
      if (i) await new Promise<void>((r) => setImmediate(r));
      if (this.phones.get(c) !== p) return;
      await frame(JSON.stringify({ t: 'part', k, i, of, s: text.slice(i * PART, (i + 1) * PART) }));
    }
  }

  private async fromPhone(c: string, p: Phone, d: string): Promise<void> {
    if (!p.channel) {
      const hello = readHello(d);
      const device = hello ? await admit(hello) : null;
      if (this.phones.get(c) !== p) return;
      if (!hello || !device) {
        this.toPhone(c, JSON.stringify({ t: 'welcome', error: 'This phone is not paired with this computer: pair it again from Settings > Remote on the computer.' }));
        return this.drop(c, true);
      }
      const k = await pcKeys();
      const { welcome, channel } = await pcWelcome({ pc: k.kx, hello });
      if (this.phones.get(c) !== p) return;
      p.device = device;
      p.channel = channel;
      this.toPhone(c, welcome);
      return;
    }
    let m = JSON.parse(await p.channel.open(d)) as Partial<Scope> & { t?: string; id?: number; m?: string; p?: string; b?: unknown; gz?: boolean; k?: string; i?: number; of?: number; s?: string };
    if (this.phones.get(c) !== p) return;
    if (m.t === 'part') {
      const text = p.parts.take(m);
      if (text === null) return;
      m = JSON.parse(text);
    }
    if (m.t === 'req' && typeof m.id === 'number' && typeof m.p === 'string') return this.request(c, p, m.id, m.m ?? 'GET', m.p, m.b, !!m.gz);
    if (m.t === 'sub' && m.scope === undefined && m.active === undefined && m.after === undefined) return this.subscribe(c, p, !!m.gz);
    if (typeof m.scope === 'number' && Number.isSafeInteger(m.scope) && m.scope >= 0) {
      if (m.t === 'sub') return this.subscribe(c, p, !!m.gz, { scope: m.scope, active: m.active, after: m.after });
      if (m.t === 'follow') {
        const events = p.events;
        try {
          // A follow sent alongside sub must not race creation of the window in the local server.
          await events?.opening;
          if (this.phones.get(c) !== p || events?.stop.signal.aborted) return;
          const res = await fetch(`http://127.0.0.1:${this.o.port}/api/events/${p.windowId}`, {
            method: 'PUT', signal: events?.stop.signal,
            headers: { Authorization: `Bearer ${this.o.token}`, 'Content-Type': 'application/json', 'X-Favilla-Device': p.device!.id },
            body: JSON.stringify({ version: m.scope, session: typeof m.active === 'string' && m.active ? m.active : undefined }),
          });
          await res.body?.cancel();
          if (!res.ok && res.status !== 404) throw new Error(`follow: HTTP ${res.status}`);
        } catch (e) {
          if (!events?.stop.signal.aborted) throw e;
        }
      }
    }
    if (m.t === 'unsub') p.events?.stop.abort();
  }

  /** A phone's request, made of the local server as the window makes it, with the phone named (its notifications). */
  private async request(c: string, phone: Phone, id: number, method: string, asked: string, body: unknown, allowGzip: boolean): Promise<void> {
    const reply = (message: unknown) => this.send(c, phone, message);
    const device = phone.device?.id;
    // Checked as the server will take it: /x/../remote/pair, backslashes and %2e%2e resolve to the path they point at,
    // where the check read the path as written and the request then went to the resolved one.
    let path = '';
    try {
      const u = new URL(asked, 'http://favilla.invalid');
      path = `${u.pathname}${u.search}`;
    } catch {
      /* not a path */
    }
    if (!asked.startsWith('/') || asked.startsWith('//') || !path || ONLY_HERE.some((re) => re.test(path))) return reply({ t: 'res', id, s: 403, b: { error: 'That is done on the computer itself.' } });
    try {
      const res = await fetch(`http://127.0.0.1:${this.o.port}/api${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.o.token}`, ...(device ? { 'X-Favilla-Device': device } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined && method !== 'GET' ? JSON.stringify(body) : undefined,
      });
      const type = res.headers.get('content-type') ?? '';
      if (/json/.test(type)) {
        const raw = await res.text();
        if (allowGzip && Buffer.byteLength(raw) >= GZIP_BYTES) {
          const compressed = await gzipJson(raw, { level: 4 });
          return reply({ t: 'res', id, s: res.status, gz: compressed.toString('base64') });
        }
        // The loopback API has already serialized the body. Keep its exact JSON inside the sealed reply.
        return this.sendRaw(c, phone, `{"t":"res","id":${JSON.stringify(id)},"s":${res.status},"b":${raw || 'null'}}`);
      }
      if (/^text\//.test(type)) return reply({ t: 'res', id, s: res.status, text: await res.text(), ct: type });
      return reply({ t: 'res', id, s: res.status, b64: Buffer.from(await res.arrayBuffer()).toString('base64'), ct: type });
    } catch (e) {
      return reply({ t: 'res', id, s: 502, b: { error: (e as Error).message } });
    }
  }

  /** Controls go immediately. Only an uninterrupted run of pieces waits for the next paint. */
  private async subscribe(c: string, p: Phone, allowGzip: boolean, scope?: Scope): Promise<void> {
    p.events?.stop.abort();
    p.allowGzip = allowGzip;
    const stop = new AbortController();
    const query = scope ? `?window=${p.windowId}&scope=${scope.scope}&active=${encodeURIComponent(scope.active ?? '')}${scope.after ? `&after=${encodeURIComponent(scope.after)}` : ''}` : '';
    const opening = fetch(`http://127.0.0.1:${this.o.port}/api/events${query}`, { headers: { Authorization: `Bearer ${this.o.token}`, 'X-Favilla-Device': p.device!.id }, signal: stop.signal });
    p.events = { stop, opening };
    // An event bigger than PART must finish before the next event/cursor. RPCs may pass between its parts.
    const enqueue = (deliver: () => Promise<void>) => {
      const write = p.eventWrites.then(() => stop.signal.aborted ? undefined : deliver());
      p.eventWrites = write.catch(e => this.fail(c, p, e));
      return write;
    };
    const send = (msg: unknown) => enqueue(() => this.send(c, p, msg));
    let batch: unknown[] = [];
    let tail: Piece | undefined;
    const slots = new Map<number, Piece>();
    let lastPieceFlushAt = -Infinity;
    let cursor: string | undefined;
    let flush: NodeJS.Timeout | null = null;
    const out = () => {
      if (flush) clearTimeout(flush);
      flush = null;
      if (tail) lastPieceFlushAt = performance.now();
      tail = undefined;
      slots.clear();
      const es = batch;
      batch = [];
      if (!es.length) return;
      const position = scope && cursor ? { cursor } : {};
      if (!p.allowGzip) return send({ t: 'evs', es, ...position });
      return enqueue(async () => {
        const events = JSON.stringify(es);
        const frame = `{"t":"evs","es":${events}${position.cursor ? `,"cursor":${JSON.stringify(position.cursor)}` : ''}}`;
        if (Buffer.byteLength(frame) <= GZIP_BYTES) return this.sendRaw(c, p, frame);
        const compressed = await gzipJson(events, { level: 4 });
        if (!stop.signal.aborted) await this.send(c, p, { t: 'evs', gz: compressed.toString('base64'), ...position });
      });
    };
    try {
      const res = await opening;
      if (!res.ok || !res.body) throw new Error(`event feed: HTTP ${res.status}`);
      const feed = scope ? windowSse(res.body, stop.signal) : readSse(res.body, stop.signal);
      for await (const sse of feed) {
        if (stop.signal.aborted) break;
        let value;
        try { value = JSON.parse(sse.data); } catch { continue; }
        const id = 'id' in sse && typeof sse.id === 'string' ? sse.id : '';
        if (scope && sse.event && sse.event !== 'message') {
          await out(); // Flush with the last included event's cursor, not the ready watermark.
          if (id) cursor = id;
          if (sse.event === 'replay') await send({ t: 'sync', kind: 'replay' });
          if (sse.event === 'ready') await send({ t: 'sync', kind: 'ready', resumed: !!value.resumed, ...(cursor ? { cursor } : {}) });
          if (sse.event === 'draft') await send({ t: 'sync', kind: 'draft', version: value.version, session: value.session ?? null, draft: value.draft ?? null });
        } else {
          if (id) cursor = id;
          if (isPiece(value)) {
            const part = prose(value);
            const prior = prose(tail);
            if (!part || !prior || prior.sessionId !== part.sessionId || prior.messageId !== part.messageId || !sameOwner(tail!, value)) slots.clear();
            const prev = part ? slots.get(part.index) : tail;
            if (prev && merge(prev, value)) tail = prev;
            else {
              batch.push(tail = value);
              if (part) slots.set(part.index, value);
            }
            flush ??= setTimeout(out, performance.now() - lastPieceFlushAt >= 40 ? 4 : 36);
          } else {
            batch.push(value);
            await out();
          }
        }
      }
      if (scope && !stop.signal.aborted) throw new Error('event feed closed');
    } catch (e) {
      if (!stop.signal.aborted) throw e;
    } finally {
      if (flush) clearTimeout(flush);
      if (!stop.signal.aborted) await out();
    }
  }
}
