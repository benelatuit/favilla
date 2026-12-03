import { b64, hasWebCrypto, newPhoneKey, phoneHello, unb64, usePrimitives, type AgreePair, type Channel, type PasskeyAuthPayload, type PasskeyRegPayload } from '@favilla/core/remote/e2e';
import { decodePasskeyHandle, encodePasskeyHandle, extractP256FromAttestation, extractP256FromSpki, passkeyAuthChallenge, passkeyRegChallenge } from '@favilla/core/remote/passkey';
import { RemoteParts } from '@favilla/core/remote/parts';
import { errorText } from './format';

/**
 * The page on a phone, opened through Favilla's relay or straight from the computer on the same network: every
 * request, the live events and the pictures go over one sealed channel to the computer (e2e.ts), never as plain
 * requests.
 *
 * Pairing supports two levels:
 * 1. Device-level Passkey (HTTPS relay): registers a discoverable OS Passkey (Apple Passwords / iCloud Keychain on iOS,
 *    Google Password Manager on Android, Windows Hello on Windows) storing only the computer's public identity in
 *    `userHandle`. Any other browser or Home Screen PWA on the same device authenticates with one Face ID / Passkey tap
 *    and binds under the same Device entry on the computer.
 * 2. Browser-only key (HTTP LAN or user choice): keeps the phone's E2E key in this browser's IndexedDB.
 *
 * Opening a `#pair=...` QR link lands on a confirmation step before burning the one-time code, so scanning inside iOS
 * Control Center Code Scanner or an in-app WebView never silently consumes the code in a disposable sandbox.
 */
export const remoteMode = typeof document !== 'undefined' && !!document.querySelector('meta[name="favilla-remote"]');

interface Pairing {
  pc: string;
  kx: string;
  name: string;
  /** The one-time pairing code, until the first handshake has used it. */
  code?: string;
}

export interface PendingPair {
  pc: string;
  kx: string;
  code: string;
  name: string;
  /** Full original pairing URL (with `#pair=...`) so the user can copy it to another browser before spending it. */
  url: string;
}

export interface PhoneEnv {
  isIOS: boolean;
  /** True when inside a known in-app WebView/scanner (WeChat, Alipay, DingTalk, etc.) whose storage is disposable. */
  inAppScanner: boolean;
  /** True when HTTPS + WebAuthn Passkeys are supported by this browser. */
  passkeyCapable: boolean;
  /** Physical device label shown in Settings > Remote (e.g. "iPhone"). */
  deviceName: string;
  /** Current browser or PWA label (e.g. "Safari", "Chrome", "PWA"). */
  browserName: string;
}

export function inspectPhoneEnv(): PhoneEnv {
  if (typeof navigator === 'undefined' || typeof location === 'undefined') {
    return { isIOS: false, inAppScanner: false, passkeyCapable: false, deviceName: 'Device', browserName: 'Browser' };
  }
  const ua = navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone =
    (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  const knownInApp = /MicroMessenger|AlipayClient|DingTalk|QQ\/|Weibo|Line\/|FBAN|FBAV|Instagram|Twitter|Snapchat|BytedanceWebview|TikTok/i.test(ua);
  const iosWebView = isIOS && !/Safari\//.test(ua) && !standalone && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
  const inAppScanner = knownInApp || iosWebView;

  const deviceName = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua) || (isIOS && !/iPhone|iPod/.test(ua))
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : 'Device';

  const browserName = standalone
    ? 'PWA'
    : knownInApp
      ? 'In-App'
      : /EdgiOS\/|Edg\//.test(ua)
        ? 'Edge'
        : /CriOS\/|Chrome\//.test(ua)
          ? 'Chrome'
          : /FxiOS\/|Firefox\//.test(ua)
            ? 'Firefox'
            : /OPiOS\/|OPR\//.test(ua)
              ? 'Opera'
              : /Safari\//.test(ua)
                ? 'Safari'
                : 'Browser';

  const isLocalhost = location.protocol === 'http:' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1');
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(location.hostname) || location.hostname.includes(':');
  const passkeyCapable =
    (location.protocol === 'https:' || isLocalhost) &&
    !isIp &&
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator.credentials?.create === 'function' &&
    typeof navigator.credentials?.get === 'function';

  return { isIOS, inAppScanner, passkeyCapable, deviceName, browserName };
}

const DB = 'favilla-remote';

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => {
      const handle = r.result;
      handle.onclose = () => { dbPromise = null; };
      handle.onversionchange = () => { handle.close(); dbPromise = null; };
      resolve(handle);
    };
    r.onerror = () => {
      dbPromise = null;
      reject(r.error);
    };
  }));
}

async function get<T>(key: string): Promise<T | undefined> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const r = d.transaction('kv').objectStore('kv').get(key);
    r.onsuccess = () => resolve(r.result as T | undefined);
    r.onerror = () => reject(r.error);
  });
}

async function put(key: string, value: unknown): Promise<void> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction('kv', 'readwrite');
    t.objectStore('kv').put(value, key);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

function parseHashPair(): PendingPair | null {
  if (typeof location === 'undefined') return null;
  const m = /#pair=([A-Za-z0-9_-]+)/.exec(location.hash);
  if (!m) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(unb64(m[1]))) as { pc?: string; kx?: string; c?: string; n?: string };
    if (!p.pc || !p.kx || !p.c) return null;
    return { pc: p.pc, kx: p.kx, code: p.c, name: p.n ?? 'Favilla', url: location.href };
  } catch {
    return null;
  }
}

/** A page over plain http on the local network has no WebCrypto: it seals with the script primitives, loaded once. */
let scripted: Promise<void> | null = null;
const primitives = (): Promise<void> => (hasWebCrypto ? Promise.resolve() : (scripted ??= import('@favilla/core/remote/e2e-script').then((m) => usePrimitives(m.scriptPrimitives))));

async function phoneKeys(): Promise<AgreePair> {
  await primitives();
  // WebCrypto keeps the private half where script cannot read it; keys made in script are bytes. Each kind has its
  // own name, so a page that gains or loses WebCrypto makes a new key instead of handing one kind to the other.
  const name = hasWebCrypto ? 'keys' : 'keys-script';
  const kept = await get<AgreePair>(name);
  if (kept) return kept;
  const fresh = await newPhoneKey();
  await put(name, fresh);
  return fresh;
}

async function exportRawPublic(pair: AgreePair): Promise<Uint8Array<ArrayBuffer>> {
  const pub = pair.publicKey as CryptoKey | { raw: Uint8Array };
  if ('raw' in pub) {
    const copy = new Uint8Array(new ArrayBuffer(pub.raw.length));
    copy.set(pub.raw);
    return copy;
  }
  return new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', pub));
}

export type RemoteState = 'confirm-pair' | 'connecting' | 'open' | 'offline' | 'unpaired' | 'refused';
type Res = { s: number; b?: unknown; text?: string; b64?: string; ct?: string };

/** The first wait before dialling again after a drop, and the most it doubles to, in ms. */
export const RETRY_MIN_MS = 400;
export const RETRY_MAX_MS = 8_000;
/** A socket that has not opened and finished the handshake in this long is given up and dialled again. */
export const CONNECT_TIMEOUT_MS = 8_000;
/** With nothing heard for this long, the page asks the other end whether the socket still carries anything. */
export const KEEPALIVE_MS = 15_000;
/** How long a keepalive ping waits for anything back before the socket counts as dead. */
export const PONG_TIMEOUT_MS = 5_000;
/** Back on screen or on a network: a socket silent this long is asked at once, and given this long to answer. */
export const WAKE_IDLE_MS = 3_000;
export const WAKE_PONG_TIMEOUT_MS = 3_000;
const PING = '{"t":"ping"}';

/** A wait of about `ms`, spread by up to 15% either way so phones that lost the same network do not dial in step. */
const jitter = (ms: number) => Math.round(ms * (0.85 + Math.random() * 0.3));

/**
 * Whether this browser unpacks gzip itself: requests then say so (`gz`), and a computer that packs big answers may send
 * one's JSON packed, in `gz` (base64), instead of `b`. A computer that does not ignores the flag.
 */
export const canDecompressGzip = typeof DecompressionStream === 'function';

/** The JSON body of an answer sent packed: base64 of its gzip bytes. */
export async function gunzipJson(data: string): Promise<unknown> {
  const unpacked = new Response(unb64(data)).body!.pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(unpacked).text());
}

export type RemoteSyncMessage =
  | { kind: 'replay' }
  | { kind: 'ready'; resumed: boolean; cursor?: string }
  | { kind: 'draft'; version: number; session: string | null; draft: unknown };

interface ScopedSub {
  onBatch: (es: unknown[], cursor?: string) => void;
  onSync: (sync: RemoteSyncMessage) => void;
  openPayload: () => { t: 'sub'; scope: number; active: string | null; after?: string };
}

/** A sealed frame as it came off the socket, its opening already begun so the next one's can start beside it. */
type Inbound = { t: string; d?: string; opening?: Promise<string>; openedBy?: Channel };

interface PreparedAuth {
  phone: AgreePair;
  phonePub: Uint8Array<ArrayBuffer>;
  eph: AgreePair;
  ephPub: Uint8Array<ArrayBuffer>;
}

/** One sealed channel to the computer, made again after every drop; requests wait for it. */
class Remote {
  state: RemoteState = 'connecting';
  error = '';
  pendingPair: PendingPair | null = null;
  private ws: WebSocket | null = null;
  private ch: Channel | null = null;
  private next = 1;
  private pending = new Map<number, (r: Res) => void>();
  private queue: (() => void)[] = [];
  private parts = new RemoteParts(() => {
    if (this.ws) this.kill(this.ws, 'backoff');
  });
  private listeners = new Set<(s: RemoteState) => void>();
  private events: ((e: unknown) => void) | null = null;
  private scoped: ScopedSub | null = null;
  private retry = RETRY_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The handshake's deadline for the socket being dialled. */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepTimer: ReturnType<typeof setInterval> | null = null;
  /** The deadline for anything to come back after a ping. */
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private pingAt = 0;
  private pongDue = 0;
  private lastInboundAt = 0;
  /**
   * The other end has answered a ping on this page. Only then does an unanswered one mean a dead socket: a server
   * from before pings were answered stays quiet, and its sockets are left alone as they always were.
   */
  private pongSeen = false;
  /** Counts the dials, so one overtaken while it waited for keys gives up instead of opening a second socket. */
  private dial = 0;
  private started = false;
  private activePairing: Pairing | null = null;
  private activePasskeyReg: PasskeyRegPayload | undefined;
  private activePasskeyAuth: { eph: AgreePair; payload: PasskeyAuthPayload } | undefined;
  /** Pre-generated keys ready synchronously inside a tap handler so iOS WebKit preserves user-gesture activation. */
  private prepared: PreparedAuth | null = null;
  private preparing: Promise<PreparedAuth> | null = null;

  onState(l: (s: RemoteState) => void): () => void {
    this.listeners.add(l);
    l(this.state);
    return () => this.listeners.delete(l);
  }

  private set(s: RemoteState, error = ''): void {
    this.state = s;
    this.error = error;
    for (const l of this.listeners) l(s);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (typeof window !== 'undefined') {
      window.addEventListener('hashchange', () => {
        const hashPair = parseHashPair();
        if (!hashPair) return;
        this.pendingPair = hashPair;
        void this.prepareAuth().catch(() => {});
        this.set('confirm-pair');
      });
      // A phone puts a page in the background, or changes network, and its socket can be dead without saying so:
      // coming back, the page dials at once or asks the socket it has, instead of waiting out a backoff or a silence.
      window.addEventListener('pageshow', () => this.wake(false));
      window.addEventListener('online', () => this.wake(true));
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.wake(false);
      });
    }
    void this.boot();
  }

  private visible(): boolean {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden';
  }

  /** Back on screen (`pageshow`, `visibilitychange`) or on a network (`online`). */
  private wake(network: boolean): void {
    if (!this.started || !this.visible()) return;
    if (this.state === 'refused' || this.state === 'unpaired' || this.state === 'confirm-pair') return;
    const ws = this.ws;
    // A dial already under way (waiting for its keys) is left to finish.
    if (!ws && this.retryTimer === null && this.state === 'connecting') return;
    if (!ws || ws.readyState >= WebSocket.CLOSING || this.retryTimer !== null) {
      // Dropped, or waiting out a backoff: dial now, and start the backoff over.
      if (ws) this.kill(ws, 'retire');
      this.retry = RETRY_MIN_MS;
      void this.connect();
      return;
    }
    // Still dialling: the handshake's own deadline covers it. Open: a socket that has said nothing for a while is asked.
    if (ws.readyState === WebSocket.OPEN && (network || Date.now() - this.lastInboundAt >= WAKE_IDLE_MS)) this.ping(ws, WAKE_PONG_TIMEOUT_MS);
  }

  /** Asks the other end for a pong; with one heard on this page before, silence until `deadline` ends the socket. */
  private ping(ws: WebSocket, deadline: number): void {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(PING);
    } catch {
      return this.kill(ws, 'now');
    }
    if (!this.pongSeen) return;
    const at = Date.now();
    // A ping already waiting keeps its earlier start, so whatever arrived since it went still counts.
    if (this.pongTimer === null) this.pingAt = at;
    else if (at + deadline >= this.pongDue) return;
    else clearTimeout(this.pongTimer);
    this.pongDue = at + deadline;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.ws === ws && this.lastInboundAt < this.pingAt) this.kill(ws, 'now');
    }, deadline);
  }

  private clearPong(): void {
    if (this.pongTimer !== null) clearTimeout(this.pongTimer);
    this.pongTimer = null;
  }

  private clearTimers(): void {
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    if (this.keepTimer !== null) clearInterval(this.keepTimer);
    this.keepTimer = null;
    this.clearPong();
  }

  /** The handshake must be done within CONNECT_TIMEOUT_MS of now, or the socket is given up and dialled again. */
  private armConnect(ws: WebSocket): void {
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws === ws && !this.ch) this.kill(ws, 'backoff');
    }, CONNECT_TIMEOUT_MS);
  }

  /**
   * Ends a socket without waiting for it to say goodbye, which a dead one never does: its handlers come off, and what a
   * close would have done is done now. `now` dials again at once, `backoff` after the usual wait, `retire` not at all.
   */
  private kill(ws: WebSocket, then: 'now' | 'backoff' | 'retire'): void {
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close();
    } catch {
      // Already closed.
    }
    if (then === 'retire') {
      if (this.ws === ws) {
        this.ws = null;
        this.clearTimers();
        this.drop('The connection to the computer dropped.');
      }
      return;
    }
    if (then === 'now') this.retry = RETRY_MIN_MS;
    this.closed(ws, then === 'now' ? 0 : undefined);
  }

  private async prepareAuth(): Promise<PreparedAuth> {
    if (this.prepared) return this.prepared;
    this.preparing ??= (async () => {
      const phone = await phoneKeys();
      const eph = await newPhoneKey();
      const [phonePub, ephPub] = await Promise.all([exportRawPublic(phone), exportRawPublic(eph)]);
      const ready: PreparedAuth = { phone, phonePub, eph, ephPub };
      this.prepared = ready;
      return ready;
    })();
    try {
      return await this.preparing;
    } finally {
      this.preparing = null;
    }
  }

  private async boot(): Promise<void> {
    const hashPair = parseHashPair();
    if (hashPair) {
      // Hold on confirmation before consuming the one-time code or clearing the URL hash, so a scan that landed in iOS
      // Control Center Code Scanner or an in-app WebView can either register an OS Passkey or copy the link to Safari.
      this.pendingPair = hashPair;
      void this.prepareAuth().catch(() => {});
      return this.set('confirm-pair');
    }
    const kept = (await get<Pairing>('pairing')) ?? null;
    if (!kept) {
      void this.prepareAuth().catch(() => {});
      return this.set('unpaired');
    }
    this.activePairing = kept;
    void this.connect();
  }

  /**
   * User tapped Pair on the confirmation screen.
   * When `withPasskey` is true, creates a discoverable OS Passkey first; if the user cancels or the in-app scanner
   * blocks Passkeys, returns an error WITHOUT touching or spending the one-time pairing code.
   */
  async confirmPair(opts: { withPasskey: boolean }): Promise<{ ok: boolean; canceled?: boolean; error?: string }> {
    const pair = this.pendingPair;
    if (!pair) return { ok: false, error: 'No pending pairing link.' };
    let passkeyReg: PasskeyRegPayload | undefined;

    if (opts.withPasskey) {
      try {
        const ready = this.prepared ?? (await this.prepareAuth());
        const challenge = await passkeyRegChallenge(unb64(pair.code), ready.phonePub);
        const userId = encodePasskeyHandle(pair.pc, unb64(pair.kx));
        const cred = (await navigator.credentials.create({
          publicKey: {
            challenge,
            rp: { name: 'Favilla', id: location.hostname },
            user: {
              id: userId,
              name: `${pair.name} (${pair.pc.slice(0, 6)})`,
              displayName: `Favilla · ${pair.name}`,
            },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            authenticatorSelection: {
              authenticatorAttachment: 'platform',
              residentKey: 'required',
              requireResidentKey: true,
              userVerification: 'preferred',
            },
            timeout: 60_000,
            attestation: 'none',
          },
        })) as PublicKeyCredential | null;
        if (!cred) return { ok: false, canceled: true };
        const resp = cred.response as AuthenticatorAttestationResponse;
        const spki = typeof resp.getPublicKey === 'function' ? resp.getPublicKey() : null;
        const pub65 =
          (spki ? extractP256FromSpki(new Uint8Array(spki)) : null) ??
          extractP256FromAttestation(new Uint8Array(resp.attestationObject));
        if (!pub65) {
          return { ok: false, error: 'This browser did not return a P-256 Passkey public key.' };
        }
        passkeyReg = {
          id: b64(new Uint8Array(cred.rawId)),
          pub: b64(pub65),
          rpId: location.hostname,
          origin: location.origin,
        };
      } catch (e) {
        const name = (e as DOMException)?.name;
        if (name === 'AbortError' || name === 'NotAllowedError') {
          return { ok: false, canceled: true, error: errorText(e) };
        }
        return { ok: false, error: errorText(e) };
      }
    }

    this.activePairing = { pc: pair.pc, kx: pair.kx, name: pair.name, code: pair.code };
    this.activePasskeyReg = passkeyReg;
    this.activePasskeyAuth = undefined;
    this.retry = RETRY_MIN_MS;
    void this.connect();
    return { ok: true };
  }

  /**
   * Authenticate this new browser (or Home Screen PWA) on an already-paired device using its OS Passkey.
   * Uses pre-generated keys so `navigator.credentials.get` stays strictly inside iOS's user-gesture window.
   */
  async signInWithPasskey(): Promise<{ ok: boolean; canceled?: boolean; error?: string }> {
    try {
      const ready = this.prepared ?? (await this.prepareAuth());
      // Consume this ephemeral keypair and pre-warm the next in case the user cancels and taps again.
      this.prepared = null;
      const ts = Math.floor(Date.now() / 1000);
      const challenge = await passkeyAuthChallenge(ready.phonePub, ready.ephPub, ts);
      const cred = (await navigator.credentials.get({
        publicKey: {
          challenge,
          rpId: location.hostname,
          userVerification: 'preferred',
          timeout: 60_000,
        },
      })) as PublicKeyCredential | null;
      if (!cred) {
        void this.prepareAuth().catch(() => {});
        return { ok: false, canceled: true };
      }
      const resp = cred.response as AuthenticatorAssertionResponse;
      if (!resp.userHandle) {
        void this.prepareAuth().catch(() => {});
        return { ok: false, error: 'This Passkey has no computer pairing data. Scan a fresh QR from Settings > Remote.' };
      }
      const unpacked = decodePasskeyHandle(new Uint8Array(resp.userHandle));
      if (!unpacked) {
        void this.prepareAuth().catch(() => {});
        return { ok: false, error: 'Unrecognized Passkey pairing data. Scan a fresh QR from Settings > Remote.' };
      }
      this.activePairing = { pc: unpacked.pc, kx: b64(unpacked.kx), name: 'Favilla' };
      this.activePasskeyReg = undefined;
      this.activePasskeyAuth = {
        eph: ready.eph,
        payload: {
          id: b64(new Uint8Array(cred.rawId)),
          authData: b64(new Uint8Array(resp.authenticatorData)),
          clientData: b64(new Uint8Array(resp.clientDataJSON)),
          sig: b64(new Uint8Array(resp.signature)),
          ts,
        },
      };
      this.retry = RETRY_MIN_MS;
      void this.connect();
      return { ok: true };
    } catch (e) {
      void this.prepareAuth().catch(() => {});
      const name = (e as DOMException)?.name;
      if (name === 'AbortError' || name === 'NotAllowedError') {
        return { ok: false, canceled: true };
      }
      return { ok: false, error: errorText(e) };
    }
  }

  /** The channel and what was under way on it let go: half-received messages, and requests told they went nowhere. */
  private drop(why: string): void {
    this.ch = null;
    this.parts.clear();
    for (const [, done] of this.pending) done({ s: 503, b: { error: why } });
    this.pending.clear();
  }

  private async connect(): Promise<void> {
    const dial = ++this.dial;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const p = this.activePairing ?? (await get<Pairing>('pairing')) ?? null;
    if (dial !== this.dial) return;
    if (!p) return this.set('unpaired');
    this.activePairing = p;
    this.set('connecting');
    const keys = await phoneKeys();
    if (dial !== this.dial) return;
    const env = inspectPhoneEnv();
    // One socket at a time: one still held (a pairing confirmed over it) is let go before the next is dialled.
    if (this.ws) this.kill(this.ws, 'retire');
    const ws = new WebSocket(`${location.protocol === 'http:' ? 'ws' : 'wss'}://${location.host}/ws/phone/${p.pc}`);
    this.ws = ws;
    this.lastInboundAt = Date.now();
    this.armConnect(ws);
    let finish: ((w: string) => Promise<Channel>) | null = null;
    // Frames are handled one after another, in the order they came, whatever each waits on (its opening, the
    // handshake, unpacking): a later, smaller frame never overtakes an earlier one.
    let rx: Promise<void> = Promise.resolve();
    const hello = async () => {
      const pkAuth = this.activePasskeyAuth;
      const h = await phoneHello({
        phone: keys,
        pc: unb64(p.kx),
        ...(pkAuth ? { eph: pkAuth.eph, passkeyAuth: pkAuth.payload } : {}),
        ...(p.code ? { code: unb64(p.code) } : {}),
        ...(this.activePasskeyReg ? { passkeyReg: this.activePasskeyReg } : {}),
        name: env.deviceName,
        browser: env.browserName,
      });
      finish = h.finish;
      if (this.ws === ws) ws.send(JSON.stringify({ t: 'data', d: h.hello }));
    };
    const handle = async (f: Inbound): Promise<void> => {
      if (this.ws !== ws) return;
      // The computer gone, its channel goes with it: when it is back, its welcome opens a new one. The old channel had
      // stayed and was handed the new welcome, which it could never open.
      if (f.t === 'offline') {
        this.drop('The computer went offline.');
        // The relay holds the socket until the computer is back: no handshake to wait for meanwhile.
        if (this.connectTimer !== null) clearTimeout(this.connectTimer);
        this.connectTimer = null;
        return this.set('offline');
      }
      if (f.t === 'online') {
        this.drop('The computer went offline.');
        this.armConnect(ws);
        return void hello().catch(() => this.kill(ws, 'backoff'));
      }
      if (f.t !== 'data' || typeof f.d !== 'string') return;
      if (!this.ch) {
        if (!finish) return;
        let opened: Channel;
        try {
          opened = await finish(f.d);
        } catch (e) {
          if (this.ws !== ws) return;
          this.activePasskeyAuth = undefined;
          this.activePasskeyReg = undefined;
          void this.prepareAuth().catch(() => {});
          this.set('refused', errorText(e));
          this.kill(ws, 'retire');
          return;
        }
        if (this.ws !== ws) return;
        this.ch = opened;
        if (this.connectTimer !== null) clearTimeout(this.connectTimer);
        this.connectTimer = null;
        // Handshake succeeded: persist browser pairing cleanly and strip `#pair=` from the address bar.
        const saved: Pairing = { pc: p.pc, kx: p.kx, name: p.name };
        this.activePairing = saved;
        this.pendingPair = null;
        this.activePasskeyReg = undefined;
        this.activePasskeyAuth = undefined;
        // A pairing that could not be kept still opens this connection; the next page asks for it again.
        await put('pairing', saved).catch(() => {});
        if (this.ws !== ws || this.ch !== opened) return;
        if (/#pair=/.test(location.hash)) history.replaceState(null, '', location.pathname);
        this.retry = RETRY_MIN_MS;
        this.set('open');
        if (this.scoped) void this.send(this.withGz(this.scoped.openPayload()));
        else if (this.events) void this.send(this.withGz({ t: 'sub' }));
        for (const go of this.queue.splice(0)) go();
        return;
      }
      const channel = this.ch;
      let msg: { t: string; id?: number; es?: unknown[]; gz?: unknown; cursor?: string; kind?: string; resumed?: boolean; version?: number; session?: string | null; draft?: unknown } & Res;
      try {
        // Begun on the channel of its moment: one that has since been replaced (the computer back online) opens it anew.
        const opened = await (f.openedBy === channel && f.opening ? f.opening : channel.open(f.d));
        if (this.ch !== channel || this.ws !== ws) return;
        const frame = JSON.parse(opened);
        if (frame.t === 'part') {
          const text = this.parts.take(frame);
          if (text === null) return;
          msg = JSON.parse(text);
        } else msg = frame;
        // Events sent packed are unpacked here, in their turn, so the batches after them keep their order.
        if (msg.t === 'evs' && typeof msg.gz === 'string') {
          const es = await gunzipJson(msg.gz);
          if (this.ch !== channel || this.ws !== ws) return;
          if (!Array.isArray(es)) throw new Error('packed events are not a list');
          msg = { ...msg, es, gz: undefined };
        }
      } catch {
        // An unreadable or incomplete message cannot answer the requests that are waiting on this connection.
        this.kill(ws, 'backoff');
        return;
      }
      if (msg.t === 'res' && msg.id) this.answer(msg as Res & { id: number });
      else if (msg.t === 'evs') {
        if (this.scoped) this.scoped.onBatch(msg.es ?? [], msg.cursor);
        else for (const e of msg.es ?? []) this.events?.(e);
      } else if (msg.t === 'sync' && this.scoped) {
        if (msg.kind === 'replay') this.scoped.onSync({ kind: 'replay' });
        else if (msg.kind === 'ready') this.scoped.onSync({ kind: 'ready', resumed: !!msg.resumed, cursor: msg.cursor });
        else if (msg.kind === 'draft' && typeof msg.version === 'number') {
          this.scoped.onSync({ kind: 'draft', version: msg.version, session: msg.session ?? null, draft: msg.draft ?? null });
        }
      }
    };
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastInboundAt = Date.now();
      // Asked once at the start, so the page learns whether this end answers pings (see pongSeen).
      try {
        ws.send(PING);
      } catch {
        // The hello below meets the same socket and fails the same way; its close dials again.
      }
      this.keepTimer = setInterval(() => {
        if (this.ws !== ws || !this.visible()) return;
        if (Date.now() - this.lastInboundAt >= KEEPALIVE_MS) this.ping(ws, PONG_TIMEOUT_MS);
      }, KEEPALIVE_MS);
      void hello().catch(() => this.kill(ws, 'backoff'));
    };
    ws.onmessage = (m) => {
      if (this.ws !== ws) return;
      this.lastInboundAt = Date.now();
      let f: Inbound;
      try {
        f = JSON.parse(String(m.data)) as Inbound;
      } catch {
        return;
      }
      if (f.t === 'pong') {
        this.pongSeen = true;
        this.clearPong();
        return;
      }
      // Opening is begun now: the channel opens frames strictly in the order asked (e2e.ts), so starting each as it
      // arrives keeps its order and lets a big frame's decrypting run while the one before is still being handled.
      if (f.t === 'data' && typeof f.d === 'string' && this.ch) {
        const opening = this.ch.open(f.d);
        opening.catch(() => {});
        f.opening = opening;
        f.openedBy = this.ch;
      }
      rx = rx.then(() => handle(f)).catch(() => {});
    };
    ws.onclose = () => this.closed(ws);
  }

  /** What a socket's end leaves behind: the channel and its requests let go, and the next dial after `delay`. */
  private closed(ws: WebSocket, delay?: number): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.clearTimers();
    this.drop('The connection to the computer dropped.');
    if (this.state === 'refused' || this.state === 'unpaired' || this.state === 'confirm-pair') return;
    if (this.state !== 'offline') this.set('connecting');
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay ?? jitter(this.retry));
    if (delay === undefined) this.retry = Math.min(this.retry * 2, RETRY_MAX_MS);
  }

  /** A subscription asks for its events packed when this browser can unpack them; a computer that cannot ignores it. */
  private withGz<T extends object>(payload: T): T & { gz?: true } {
    return canDecompressGzip ? { ...payload, gz: true } : payload;
  }

  /** An answer to a request, unpacked first when the computer sent its body packed (`gz`). */
  private answer(msg: Res & { id: number; gz?: unknown }): void {
    const done = this.pending.get(msg.id);
    this.pending.delete(msg.id);
    if (!done) return;
    if (typeof msg.gz !== 'string') return done(msg);
    const { gz, ...rest } = msg;
    // Unpacked beside the channel's other messages: an answer only ever waits on itself.
    void gunzipJson(gz).then(
      (b) => done({ ...rest, b }),
      () => done({ s: 502, b: { error: 'An answer from the computer could not be unpacked.' } }),
    );
  }

  private async send(message: unknown): Promise<void> {
    if (!this.ch || !this.ws) return;
    this.ws.send(JSON.stringify({ t: 'data', d: await this.ch.seal(JSON.stringify(message)) }));
  }

  /**
   * One request over the channel. Aborted through `signal`, it leaves the queue (or stops waiting for its answer) at
   * once and rejects with the signal's reason; the computer's late answer, if any, is dropped.
   */
  request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Res> {
    this.start();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      let id = 0;
      const settle = (r: Res) => {
        signal?.removeEventListener('abort', abort);
        resolve(r);
      };
      const go = () => {
        id = this.next++;
        this.pending.set(id, settle);
        void this.send({ t: 'req', id, m: method, p: path, ...(body !== undefined ? { b: body } : {}), ...(canDecompressGzip ? { gz: true } : {}) });
      };
      const abort = () => {
        const queued = this.queue.indexOf(go);
        if (queued >= 0) this.queue.splice(queued, 1);
        if (id) this.pending.delete(id);
        reject(signal!.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (this.ch) go();
      else this.queue.push(go);
    });
  }

  subscribe(onEvent: (e: unknown) => void): () => void {
    this.events = onEvent;
    this.start();
    if (this.ch) void this.send(this.withGz({ t: 'sub' }));
    return () => {
      this.events = null;
      void this.send({ t: 'unsub' });
    };
  }

  subscribeScoped(opts: {
    initialActive: string | null;
    onBatch: (es: unknown[], cursor?: string) => void;
    onSync: (sync: RemoteSyncMessage) => void;
    openPayload: () => { t: 'sub'; scope: number; active: string | null; after?: string };
  }): { close: () => void; follow: (scope: number, active: string | null) => void } {
    const entry: ScopedSub = {
      onBatch: opts.onBatch,
      onSync: opts.onSync,
      openPayload: opts.openPayload,
    };
    this.scoped = entry;
    this.start();
    if (this.ch) void this.send(this.withGz(entry.openPayload()));
    return {
      close: () => {
        if (this.scoped === entry) this.scoped = null;
        void this.send({ t: 'unsub' });
      },
      follow: (scope, active) => {
        if (this.scoped === entry && this.ch) void this.send({ t: 'follow', scope, active });
      },
    };
  }
}

export const remote = new Remote();

interface Picture {
  src: string;
  images: Set<HTMLImageElement>;
  url?: string;
  loading?: boolean;
  retry?: number;
}

/**
 * Pictures in the page point at the computer's /api paths. While any image shows one, share its request and
 * object URL over the sealed channel. The last image leaving also releases the decoded picture.
 */
export function watchPictures(): () => void {
  const pictures = new Map<string, Picture>();
  const shown = new Map<HTMLImageElement, Picture>();

  const release = (img: HTMLImageElement) => {
    const p = shown.get(img);
    if (!p) return;
    shown.delete(img);
    delete img.dataset.remoteSrc;
    p.images.delete(img);
    if (p.images.size) return;
    pictures.delete(p.src);
    window.clearTimeout(p.retry);
    if (p.url) URL.revokeObjectURL(p.url);
  };

  const load = async (p: Picture, retry = true) => {
    if (p.url || p.loading || !p.images.size) return;
    window.clearTimeout(p.retry);
    p.retry = undefined;
    p.loading = true;
    let transient = true;
    try {
      const r = await remote.request('GET', p.src.replace(/^\/api/, ''));
      if (pictures.get(p.src) !== p) return;
      transient = r.s >= 500 || r.s < 400;
      if (r.s >= 400 || !r.b64) throw new Error(`picture ${r.s}`);
      p.url = URL.createObjectURL(new Blob([unb64(r.b64)], { type: r.ct || 'application/octet-stream' }));
      for (const img of p.images) if (img.isConnected && !img.hasAttribute('src')) img.setAttribute('src', p.url);
    } catch {
      if (pictures.get(p.src) !== p) return;
      for (const img of p.images) if (!img.hasAttribute('src')) img.setAttribute('alt', img.alt || 'picture');
      // Retry once while on screen. After a disconnect the new channel retries any still-visible failures.
      if (retry && transient && remote.state === 'open') p.retry = window.setTimeout(() => void load(p, false), 500);
    } finally {
      p.loading = false;
    }
  };

  const swap = (img: HTMLImageElement) => {
    const src = img.getAttribute('src');
    const previous = shown.get(img);
    if (previous && (src === previous.url || (src === null && !previous.url))) return;
    if (previous && src !== previous.src) release(img);
    if (!src?.startsWith('/api/')) return;
    let p = pictures.get(src);
    if (!p) pictures.set(src, (p = { src, images: new Set() }));
    p.images.add(img);
    shown.set(img, p);
    img.dataset.remoteSrc = src;
    if (p.url) img.setAttribute('src', p.url);
    else {
      img.removeAttribute('src');
      void load(p);
    }
  };

  const isImg = (node: Node): node is HTMLImageElement => node.nodeType === 1 && (node as Element).tagName === 'IMG';
  // What the page changed since the last frame, looked at once per frame: a streamed reply changes the page many times
  // a frame, and looking into every added element each time was the work of the whole frame on a phone.
  const images = new Set<HTMLImageElement>();
  const boxes = new Set<Element>();
  let removed = false;
  let frame = 0;
  const flush = () => {
    frame = 0;
    const touched = images;
    for (const box of boxes) {
      // A box gone again before its frame took its pictures with it: they are released below if they were shown.
      if (!box.isConnected) continue;
      for (const img of box.getElementsByTagName('img')) touched.add(img);
    }
    boxes.clear();
    // A re-render may add a new image for the same picture before removing the old one.
    for (const img of touched) if (img.isConnected) swap(img);
    touched.clear();
    if (removed) {
      removed = false;
      for (const img of [...shown.keys()]) if (!img.isConnected) release(img);
    }
  };
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') {
        if (isImg(r.target)) images.add(r.target);
        continue;
      }
      for (const n of r.addedNodes) {
        // Text, and elements with nothing inside them, can hold no picture.
        if (n.nodeType !== 1) continue;
        if (isImg(n)) images.add(n);
        else if ((n as Element).childElementCount > 0) boxes.add(n as Element);
      }
      // What left only matters for the images already shown, which are few: they are checked, not the removed trees.
      if (r.removedNodes.length && shown.size) removed = true;
    }
    if (!frame && (images.size || boxes.size || removed)) frame = requestAnimationFrame(flush);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  const off = remote.onState((state) => {
    if (state === 'open') for (const p of pictures.values()) void load(p);
  });
  document.querySelectorAll<HTMLImageElement>('img[src^="/api/"]').forEach(swap);
  return () => {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    off();
    for (const [img, p] of shown) {
      if (img.isConnected && (!img.hasAttribute('src') || img.getAttribute('src') === p.url)) img.setAttribute('src', p.src);
      release(img);
    }
  };
}
