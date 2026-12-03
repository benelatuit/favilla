import fs from 'node:fs';
import path from 'node:path';
import { appPath } from '../util/paths';
import { writeFileAtomic } from '../auth/store';
import { seal, unseal } from '../store/seal';
import { b64, exportPrivate, importAgreementPrivate, importSigningPrivate, newAgreementKey, newSigningKey, pairProof, pcIdOf, rawPublic, sha256, unb64, type Hello, type Jwk, type Key, type KeyPair } from './e2e';
import { validatePasskeyRegistration, verifyPasskeyAssertion } from './passkey';

/** One browser or Home Screen PWA key bound under a paired physical device. */
export interface BrowserKey {
  pub: string;
  label: string;
  added: number;
  seen?: number;
}

/** OS-level WebAuthn Passkey bound to a paired device so any browser on that device can authenticate. */
export interface DevicePasskey {
  id: string;
  pub: string;
  rpId: string;
  origin: string;
  signCount: number;
}

/** A phone this computer has paired with: its device identity, bound browser keys, optional Passkey, and last seen time. */
export interface Device {
  id: string;
  /** Primary browser public key (retained for backwards compatibility with earlier remote.json files). */
  pub: string;
  /** All browser/PWA E2E public keys bound to this physical device. */
  browsers?: BrowserKey[];
  /** Device-level OS Passkey allowing any browser on this device to authenticate without re-scanning. */
  passkey?: DevicePasskey;
  name: string;
  added: number;
  seen?: number;
}

interface Saved {
  v: 1;
  signPub: string;
  kxPub: string;
  /** The two private keys, sealed with this account's data key (store/seal.ts). */
  secret: string;
  devices: Device[];
  /** The port the door for phones on the same network last opened on: a paired phone's page lives at that address. */
  lanPort?: number;
}

export interface PcKeys {
  id: string;
  signPub: Uint8Array;
  sign: Key;
  kx: KeyPair;
  kxPub: Uint8Array;
}

const file = () => appPath('remote.json');

function read(): Saved | null {
  try {
    const s = JSON.parse(fs.readFileSync(file(), 'utf8')) as Saved;
    return s.v === 1 && s.signPub && s.kxPub && s.secret ? s : null;
  } catch {
    return null;
  }
}

function write(s: Saved): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  writeFileAtomic(file(), JSON.stringify(s, null, 2));
}

let keys: Promise<PcKeys> | null = null;

/** This computer's keys for remote control, made on first use and kept sealed. */
export function pcKeys(): Promise<PcKeys> {
  keys ??= (async () => {
    let s = read();
    if (!s) {
      const signing = await newSigningKey();
      const kx = await newAgreementKey(true);
      const secret = JSON.stringify({ sign: await exportPrivate(signing.privateKey), kx: await exportPrivate(kx.privateKey) });
      s = { v: 1, signPub: b64(await rawPublic(signing.publicKey)), kxPub: b64(await rawPublic(kx.publicKey)), secret: seal(Buffer.from(secret)).toString('base64'), devices: [] };
      write(s);
    }
    const secret = JSON.parse(unseal(Buffer.from(s.secret, 'base64')).toString('utf8')) as { sign: Jwk; kx: Jwk };
    const signPub = unb64(s.signPub);
    const kxPub = unb64(s.kxPub);
    const kxPrivate = await importAgreementPrivate(secret.kx);
    const kxPublic = await globalThis.crypto.subtle.importKey('raw', kxPub, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
    return { id: await pcIdOf(signPub), signPub, sign: await importSigningPrivate(secret.sign), kx: { privateKey: kxPrivate, publicKey: kxPublic }, kxPub };
  })();
  keys.catch(() => (keys = null));
  return keys;
}

export function devices(): Device[] {
  return read()?.devices ?? [];
}

export function forgetDevice(id: string): void {
  const s = read();
  if (!s) return;
  write({ ...s, devices: s.devices.filter((d) => d.id !== id) });
}

export function lastLanPort(): number | undefined {
  return read()?.lanPort;
}

export function keepLanPort(port: number): void {
  const s = read();
  if (s && s.lanPort !== port) write({ ...s, lanPort: port });
}

function saveDevice(d: Device): void {
  const s = read();
  if (!s) return;
  write({ ...s, devices: [...s.devices.filter((x) => x.id !== d.id), d] });
}

/** Pairing codes shown on this computer's screen: one use each, ten minutes. In memory only. */
const codes = new Map<string, number>();
const CODE_MS = 10 * 60_000;
/** Single-use ephemeral public keys already accepted via Passkey assertions (prevents replay within the skew window). */
const seenPasskeyEphs = new Map<string, number>();
const EPH_TTL_MS = 5 * 60_000;
const MAX_BROWSERS_PER_DEVICE = 12;

export function newPairingCode(): { code: Uint8Array; expires: number } {
  const code = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const expires = Date.now() + CODE_MS;
  codes.set(b64(code), expires);
  return { code, expires };
}

function upsertBrowser(existing: BrowserKey[] | undefined, fallbackPub: string, fallbackAdded: number, pub: string, label: string, now: number): BrowserKey[] {
  const base: BrowserKey[] = existing?.length
    ? existing.map((b) => ({ ...b }))
    : [{ pub: fallbackPub, label: 'Browser', added: fallbackAdded, seen: fallbackAdded }];
  const found = base.find((b) => b.pub === pub);
  if (found) {
    found.seen = now;
    if (label) found.label = label;
  } else {
    base.push({ pub, label: label || 'Browser', added: now, seen: now });
  }
  base.sort((a, b) => (b.seen ?? b.added) - (a.seen ?? a.added));
  return base.slice(0, MAX_BROWSERS_PER_DEVICE);
}

/**
 * Whether a hello may go on to a handshake:
 * 1. From a known browser key belonging to a paired device;
 * 2. From a new browser on a paired device proving possession of that device's OS Passkey (binds the new browser key
 *    under the same device so forgetting the device revokes every browser at once);
 * 3. From a pairing attempt proving it saw an active one-time code shown on this computer's screen (optionally
 *    attaching a new OS Passkey to the paired device).
 */
export async function admit(hello: Hello): Promise<Device | null> {
  const pub = b64(hello.phone);
  const now = Date.now();
  const list = devices();

  // 1. Existing browser key already bound to a paired device
  const known = list.find((d) => d.pub === pub || d.browsers?.some((b) => b.pub === pub));
  if (known) {
    let passkey = known.passkey;
    if (hello.pair && hello.passkeyReg) {
      for (const [code, expires] of codes) {
        if (expires < now) {
          codes.delete(code);
          continue;
        }
        if ((await pairProof(unb64(code), hello.phone, hello.eph)) !== hello.pair) continue;
        codes.delete(code);
        if (await validatePasskeyRegistration(hello.passkeyReg)) {
          passkey = {
            id: hello.passkeyReg.id,
            pub: hello.passkeyReg.pub,
            rpId: hello.passkeyReg.rpId,
            origin: hello.passkeyReg.origin,
            signCount: 0,
          };
        }
        break;
      }
    }
    const browsers =
      known.browsers?.length || hello.browser
        ? upsertBrowser(known.browsers, known.pub, known.added, pub, hello.browser || '', now)
        : known.browsers;
    const seen: Device = { ...known, ...(browsers ? { browsers } : {}), ...(passkey ? { passkey } : {}), seen: now };
    saveDevice(seen);
    return seen;
  }

  // 2. Cross-browser device authentication via registered OS Passkey
  if (hello.passkeyAuth) {
    const auth = hello.passkeyAuth;
    const target = list.find((d) => d.passkey?.id === auth.id);
    if (target?.passkey) {
      for (const [k, exp] of seenPasskeyEphs) if (exp < now) seenPasskeyEphs.delete(k);
      const ephKey = b64(hello.eph);
      if (!seenPasskeyEphs.has(ephKey)) {
        try {
          const check = await verifyPasskeyAssertion(
            {
              pub: unb64(target.passkey.pub),
              rpId: target.passkey.rpId,
              origin: target.passkey.origin,
              signCount: target.passkey.signCount,
            },
            {
              authData: unb64(auth.authData),
              clientData: unb64(auth.clientData),
              sig: unb64(auth.sig),
              ts: auth.ts,
            },
            hello.phone,
            hello.eph,
            Math.floor(now / 1000),
          );
          if (check.ok) {
            seenPasskeyEphs.set(ephKey, now + EPH_TTL_MS);
            const updated: Device = {
              ...target,
              browsers: upsertBrowser(target.browsers, target.pub, target.added, pub, hello.browser || 'Browser', now),
              passkey: { ...target.passkey, signCount: check.signCount },
              seen: now,
            };
            saveDevice(updated);
            return updated;
          }
        } catch {
          /* malformed base64url in assertion */
        }
      }
    }
  }

  // 3. Initial pairing via one-time code shown on this computer's screen
  if (!hello.pair) return null;
  for (const [code, expires] of codes) {
    if (expires < now) {
      codes.delete(code);
      continue;
    }
    if ((await pairProof(unb64(code), hello.phone, hello.eph)) !== hello.pair) continue;
    codes.delete(code);
    let passkey: DevicePasskey | undefined;
    if (hello.passkeyReg && (await validatePasskeyRegistration(hello.passkeyReg))) {
      passkey = {
        id: hello.passkeyReg.id,
        pub: hello.passkeyReg.pub,
        rpId: hello.passkeyReg.rpId,
        origin: hello.passkeyReg.origin,
        signCount: 0,
      };
    }
    const id = b64(await sha256(hello.phone)).slice(0, 16);
    const browsers: BrowserKey[] = [{ pub, label: hello.browser || 'Browser', added: now, seen: now }];
    const d: Device = {
      id,
      pub,
      browsers,
      ...(passkey ? { passkey } : {}),
      name: hello.name || 'Phone',
      added: now,
      seen: now,
    };
    saveDevice(d);
    return d;
  }
  return null;
}
