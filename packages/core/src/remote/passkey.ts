/**
 * Device-level WebAuthn Passkey helpers shared by the phone page (browser) and the computer (Node).
 *
 * A paired phone registers one discoverable platform Passkey in the OS credential store (Apple Passwords / iCloud
 * Keychain on iOS & macOS, Google Password Manager on Android, Windows Hello on Windows). Because Passkeys belong to
 * the OS rather than a single browser's IndexedDB, any other browser or Home Screen PWA on that same device can prove
 * possession of the Passkey and bind its own E2E key under the same paired Device entry without re-scanning a QR code.
 *
 * The discoverable Passkey's `user.id` (`userHandle`, max 64 bytes per WebAuthn) packs the computer's public identity:
 *   [0x01 (1B version) | pcId (22B ASCII) | compressed P-256 kxPub (33B)] = 56 bytes
 * Only public values live in `userHandle`, so a brand-new empty browser learns which computer to dial straight from
 * the OS Passkey sheet without any server-side directory on the relay.
 */
import { b64, importSigningPublic, sha256, unb64 } from './e2e';

const enc = new TextEncoder();
const dec = new TextDecoder();

// NIST P-256 curve parameters (secp256r1). p === 3 (mod 4), so square roots are rhs^((p+1)/4) mod p.
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const P256_SQRT_EXP = (P256_P + 1n) >> 2n;

// Standard ASN.1 SPKI prefix for an uncompressed EC P-256 public key (26 bytes before the 0x04 || X || Y point).
const P256_SPKI_PREFIX = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

const HANDLE_VERSION = 1;
const PC_ID_LEN = 22;
const COMP_P256_LEN = 33;
const HANDLE_LEN = 1 + PC_ID_LEN + COMP_P256_LEN; // 56 bytes <= 64-byte WebAuthn userHandle limit
const PC_ID_RE = /^[A-Za-z0-9_-]{22}$/;

const PASSKEY_SKEW_SEC = 180;

function bytesToBigInt(u: Uint8Array): bigint {
  let n = 0n;
  for (const b of u) n = (n << 8n) | BigInt(b);
  return n;
}

function bigIntToBytes32(n: bigint): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(32));
  let v = n;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function mod(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let res = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return res;
}

function cat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(parts.reduce((n, p) => n + p.length, 0)));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function timingSafeEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Compress a 65-byte uncompressed P-256 point (`0x04 || X || Y`) into 33 bytes (`0x02/0x03 || X`). */
export function compressP256(pub65: Uint8Array): Uint8Array<ArrayBuffer> {
  if (pub65.length !== 65 || pub65[0] !== 0x04) throw new Error('expected 65-byte uncompressed P-256 public key');
  const out = new Uint8Array(new ArrayBuffer(COMP_P256_LEN));
  out[0] = (pub65[64] & 1) === 1 ? 0x03 : 0x02;
  out.set(pub65.subarray(1, 33), 1);
  return out;
}

/** Decompress a 33-byte P-256 point back into a 65-byte uncompressed point, verifying it lies on the curve. */
export function decompressP256(comp33: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (comp33.length !== COMP_P256_LEN || (comp33[0] !== 0x02 && comp33[0] !== 0x03)) return null;
  const x = bytesToBigInt(comp33.subarray(1, 33));
  if (x >= P256_P) return null;
  const rhs = mod(x * x * x - 3n * x + P256_B, P256_P);
  let y = modPow(rhs, P256_SQRT_EXP, P256_P);
  if (mod(y * y, P256_P) !== rhs) return null;
  const wantOdd = comp33[0] === 0x03;
  if (((y & 1n) === 1n) !== wantOdd) y = P256_P - y;
  const out = new Uint8Array(new ArrayBuffer(65));
  out[0] = 0x04;
  out.set(comp33.subarray(1, 33), 1);
  out.set(bigIntToBytes32(y), 33);
  return out;
}

/** Pack `(pcId, pc.kxPub)` into a 56-byte WebAuthn `userHandle` for discoverable Passkeys. */
export function encodePasskeyHandle(pcId: string, kxPub65: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!PC_ID_RE.test(pcId)) throw new Error('invalid computer id');
  const idBytes = enc.encode(pcId);
  const comp = compressP256(kxPub65);
  const out = new Uint8Array(new ArrayBuffer(HANDLE_LEN));
  out[0] = HANDLE_VERSION;
  out.set(idBytes, 1);
  out.set(comp, 1 + PC_ID_LEN);
  return out;
}

/** Unpack `(pcId, pc.kxPub)` from a WebAuthn `userHandle`. Returns null if malformed. */
export function decodePasskeyHandle(handle: Uint8Array): { pc: string; kx: Uint8Array<ArrayBuffer> } | null {
  if (handle.length !== HANDLE_LEN || handle[0] !== HANDLE_VERSION) return null;
  const pc = dec.decode(handle.subarray(1, 1 + PC_ID_LEN));
  if (!PC_ID_RE.test(pc)) return null;
  const kx = decompressP256(handle.subarray(1 + PC_ID_LEN));
  if (!kx) return null;
  return { pc, kx };
}

/** Deterministic challenge signed during initial Passkey registration. */
export async function passkeyRegChallenge(code: Uint8Array, phonePub: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return sha256(cat(enc.encode('favilla-passkey-reg-v1'), code, phonePub));
}

/**
 * Deterministic challenge signed during cross-browser device authentication.
 * Binds the new browser's static ECDH key, single-use ephemeral key, and current unix timestamp so assertions cannot
 * be replayed or transplanted onto another connection.
 */
export async function passkeyAuthChallenge(phonePub: Uint8Array, ephPub: Uint8Array, ts: number): Promise<Uint8Array<ArrayBuffer>> {
  const tsBytes = new Uint8Array(new ArrayBuffer(8));
  new DataView(tsBytes.buffer).setBigUint64(0, BigInt(Math.floor(ts)));
  return sha256(cat(enc.encode('favilla-passkey-auth-v1'), phonePub, ephPub, tsBytes));
}

/** Extract the raw 65-byte uncompressed P-256 public key from a WebAuthn `getPublicKey()` SPKI DER buffer. */
export function extractP256FromSpki(spki: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (spki.length !== P256_SPKI_PREFIX.length + 65) return null;
  for (let i = 0; i < P256_SPKI_PREFIX.length; i++) if (spki[i] !== P256_SPKI_PREFIX[i]) return null;
  if (spki[P256_SPKI_PREFIX.length] !== 0x04) return null;
  const out = new Uint8Array(new ArrayBuffer(65));
  out.set(spki.subarray(P256_SPKI_PREFIX.length));
  return out;
}

/** Minimal CBOR decoder covering the subset WebAuthn uses in attestationObject and COSE keys. */
function decodeCbor(buf: Uint8Array, offset = 0): { value: unknown; next: number } {
  if (offset >= buf.length) throw new Error('truncated cbor');
  const first = buf[offset++];
  const major = first >> 5;
  const ai = first & 0x1f;
  let arg: number;
  if (ai < 24) arg = ai;
  else if (ai === 24) {
    if (offset + 1 > buf.length) throw new Error('truncated cbor');
    arg = buf[offset++];
  } else if (ai === 25) {
    if (offset + 2 > buf.length) throw new Error('truncated cbor');
    arg = (buf[offset] << 8) | buf[offset + 1];
    offset += 2;
  } else if (ai === 26) {
    if (offset + 4 > buf.length) throw new Error('truncated cbor');
    arg = new DataView(buf.buffer, buf.byteOffset + offset, 4).getUint32(0, false);
    offset += 4;
  } else {
    throw new Error('unsupported cbor length');
  }
  if (major === 0) return { value: arg, next: offset };
  if (major === 1) return { value: -1 - arg, next: offset };
  if (major === 2) {
    if (offset + arg > buf.length) throw new Error('truncated cbor bytes');
    return { value: buf.subarray(offset, offset + arg), next: offset + arg };
  }
  if (major === 3) {
    if (offset + arg > buf.length) throw new Error('truncated cbor text');
    return { value: dec.decode(buf.subarray(offset, offset + arg)), next: offset + arg };
  }
  if (major === 4) {
    const arr: unknown[] = [];
    for (let i = 0; i < arg; i++) {
      const item = decodeCbor(buf, offset);
      arr.push(item.value);
      offset = item.next;
    }
    return { value: arr, next: offset };
  }
  if (major === 5) {
    const map = new Map<unknown, unknown>();
    for (let i = 0; i < arg; i++) {
      const k = decodeCbor(buf, offset);
      const v = decodeCbor(buf, k.next);
      map.set(k.value, v.value);
      offset = v.next;
    }
    return { value: map, next: offset };
  }
  if (major === 7) {
    if (ai === 20) return { value: false, next: offset };
    if (ai === 21) return { value: true, next: offset };
    if (ai === 22) return { value: null, next: offset };
  }
  throw new Error('unsupported cbor type');
}

/** Fallback extractor: pull raw 65-byte ES256 P-256 public key from WebAuthn `attestationObject`. */
export function extractP256FromAttestation(attestationObject: Uint8Array): Uint8Array<ArrayBuffer> | null {
  try {
    const top = decodeCbor(attestationObject).value;
    if (!(top instanceof Map)) return null;
    const authData = top.get('authData');
    if (!(authData instanceof Uint8Array) || authData.length < 55) return null;
    // Flag bit 6 (0x40): AT (attested credential data included)
    if ((authData[32] & 0x40) === 0) return null;
    const credIdLen = (authData[53] << 8) | authData[54];
    const coseOffset = 55 + credIdLen;
    if (coseOffset >= authData.length) return null;
    const cose = decodeCbor(authData, coseOffset).value;
    if (!(cose instanceof Map)) return null;
    // COSE EC2 (kty=2), ES256 (alg=-7), P-256 (crv=1), x=-2 (32B), y=-3 (32B)
    if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) return null;
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) return null;
    const out = new Uint8Array(new ArrayBuffer(65));
    out[0] = 0x04;
    out.set(x, 1);
    out.set(y, 33);
    return out;
  } catch {
    return null;
  }
}

/** Convert an ASN.1 DER-encoded ECDSA P-256 signature (as WebAuthn returns) into 64-byte IEEE P1363 `(r || s)`. */
export function derToP1363(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (der.length < 8 || der[0] !== 0x30) return null;
  let pos = 1;
  let seqLen = der[pos++];
  if (seqLen & 0x80) {
    const n = seqLen & 0x7f;
    if (n !== 1 || pos >= der.length) return null;
    seqLen = der[pos++];
  }
  if (pos + seqLen !== der.length) return null;

  const readInt32 = (): Uint8Array | null => {
    if (pos + 2 > der.length || der[pos++] !== 0x02) return null;
    const len = der[pos++];
    if (len === 0 || pos + len > der.length) return null;
    let slice = der.subarray(pos, pos + len);
    pos += len;
    // Strip single leading 0x00 sign pad if present
    while (slice.length > 32 && slice[0] === 0x00) slice = slice.subarray(1);
    if (slice.length > 32) return null;
    const out = new Uint8Array(32);
    out.set(slice, 32 - slice.length);
    return out;
  };

  const r = readInt32();
  const s = readInt32();
  if (!r || !s || pos !== der.length) return null;
  const out = new Uint8Array(new ArrayBuffer(64));
  out.set(r, 0);
  out.set(s, 32);
  return out;
}

/** Convert a 64-byte IEEE P1363 `(r || s)` ECDSA signature into ASN.1 DER (used in tests and interop). */
export function p1363ToDer(sig64: Uint8Array): Uint8Array<ArrayBuffer> {
  if (sig64.length !== 64) throw new Error('expected 64-byte P1363 signature');
  const encodeInt = (part: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < part.length - 1 && part[i] === 0) i++;
    const trimmed = part.subarray(i);
    const pad = (trimmed[0] & 0x80) !== 0;
    const out = new Uint8Array(2 + trimmed.length + (pad ? 1 : 0));
    out[0] = 0x02;
    out[1] = trimmed.length + (pad ? 1 : 0);
    if (pad) out[2] = 0;
    out.set(trimmed, pad ? 3 : 2);
    return out;
  };
  const r = encodeInt(sig64.subarray(0, 32));
  const s = encodeInt(sig64.subarray(32, 64));
  const body = cat(r, s);
  const head = body.length < 128 ? new Uint8Array([0x30, body.length]) : new Uint8Array([0x30, 0x81, body.length]);
  return cat(head, body);
}

export interface StoredPasskeySpec {
  pub: Uint8Array;
  rpId: string;
  origin: string;
  signCount: number;
}

export interface PasskeyAssertionInput {
  authData: Uint8Array;
  clientData: Uint8Array;
  sig: Uint8Array;
  ts: number;
}

/**
 * Cryptographically verify a phone's WebAuthn Passkey assertion on the computer side before binding a new browser key.
 */
export async function verifyPasskeyAssertion(
  expected: StoredPasskeySpec,
  proof: PasskeyAssertionInput,
  phonePub: Uint8Array,
  ephPub: Uint8Array,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ ok: true; signCount: number } | { ok: false; reason: string }> {
  if (!Number.isFinite(proof.ts) || Math.abs(nowSec - proof.ts) > PASSKEY_SKEW_SEC) {
    return { ok: false, reason: 'expired' };
  }
  if (proof.authData.length < 37) return { ok: false, reason: 'bad-auth-data' };

  // 1. Validate clientDataJSON: type, origin, and challenge bound to (phonePub, ephPub, ts)
  let cd: { type?: string; challenge?: string; origin?: string };
  try {
    cd = JSON.parse(dec.decode(proof.clientData)) as { type?: string; challenge?: string; origin?: string };
  } catch {
    return { ok: false, reason: 'bad-client-data' };
  }
  if (cd.type !== 'webauthn.get') return { ok: false, reason: 'bad-type' };
  if (cd.origin !== expected.origin) return { ok: false, reason: 'origin-mismatch' };
  const wantChallenge = b64(await passkeyAuthChallenge(phonePub, ephPub, proof.ts));
  if (cd.challenge !== wantChallenge) return { ok: false, reason: 'challenge-mismatch' };

  // 2. Validate authenticatorData: rpIdHash, UP flag, monotonic signCount (allowing 0->0 for synced Apple passkeys)
  const wantRpHash = await sha256(enc.encode(expected.rpId));
  if (!timingSafeEq(proof.authData.subarray(0, 32), wantRpHash)) return { ok: false, reason: 'rpid-mismatch' };
  if ((proof.authData[32] & 0x01) === 0) return { ok: false, reason: 'user-not-present' };
  const signCount = new DataView(proof.authData.buffer, proof.authData.byteOffset + 33, 4).getUint32(0, false);
  if ((expected.signCount > 0 || signCount > 0) && signCount <= expected.signCount) {
    return { ok: false, reason: 'sign-count-rollback' };
  }

  // 3. Verify ECDSA P-256 signature over (authData || SHA-256(clientDataJSON))
  const sig64 = derToP1363(proof.sig);
  if (!sig64) return { ok: false, reason: 'bad-sig-der' };
  const cdHash = await sha256(proof.clientData);
  const signed = cat(proof.authData, cdHash);
  try {
    const key = await importSigningPublic(expected.pub);
    const valid = await globalThis.crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig64, signed);
    if (!valid) return { ok: false, reason: 'sig-invalid' };
  } catch {
    return { ok: false, reason: 'sig-error' };
  }
  return { ok: true, signCount };
}

/** Validate a Passkey registration payload sent alongside a valid pairing proof. */
export async function validatePasskeyRegistration(reg: { id: string; pub: string; rpId: string; origin: string }): Promise<boolean> {
  if (!reg.id || reg.id.length > 512 || !reg.pub || !reg.rpId || !reg.origin) return false;
  let u: URL;
  try {
    u = new URL(reg.origin);
  } catch {
    return false;
  }
  const isHttps = u.protocol === 'https:';
  const isLocalhost = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  if (!isHttps && !isLocalhost) return false;
  // WebAuthn rpId must be a valid domain suffix of origin's hostname (not an IP address)
  const host = u.hostname.toLowerCase();
  const rp = reg.rpId.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(rp) || rp.includes(':')) return false;
  if (host !== rp && !host.endsWith(`.${rp}`)) return false;
  try {
    const pub = unb64(reg.pub);
    if (pub.length !== 65 || pub[0] !== 0x04) return false;
    await importSigningPublic(pub);
    return true;
  } catch {
    return false;
  }
}
