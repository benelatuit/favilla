import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { buildPsychoacousticBins, diagnoseEarHarshness, finalizePsychoacoustics, type PsychoacousticMetrics } from './psychoacoustics';
import { pitchName } from './theory';

export interface AudioAnalysis {
  durationSec: number;
  sliced?: [number, number];
  sampleRate: number;
  channels: number;
  lufs: number;
  peakDb: number;
  rangeDb: number;
  crestDb: number;
  sectionLufs: number[];
  clippedSamples: number;
  clicks: number;
  clickDetails: { timeSec: number; sample: number; step: number }[];
  seamDb: number;
  silences: [number, number][];
  stereo: { widthDb: number; phaseCorr: number; balanceDb: number };
  bandsPct: { sub: number; bass: number; lowMid: number; presence: number; air: number };
  detailBandsPct: { sub: number; bass: number; body: number; core: number; glare: number; sparkle: number; highAir: number };
  earGlareDb: number;
  peakEarGlareDb: number;
  sharpnessAcum: number;
  highFlatness: number;
  centroidHz: number;
  timbreNotes: string[];
  bpm: number;
  bpmConfidence: number;
  onsetRate: number;
  key: string;
  altKey: string;
  modulation?: string;
  keyConfidence: number;
  chroma: number[];
  chords: { timeSec: number; endSec: number; symbol: string }[];
  contour: { timeSec: number; midi: number; hz: number }[];
  spectrogram: number[][];
  chromagram: number[][];
  envelopeDb: number[];
}

export interface ListenOptions {
  startSec?: number;
  endSec?: number;
  maxSec?: number;
}

const PC_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const MODE_PROFILES: { name: string; weights: number[]; bias: number; charPc?: number; vsPc?: number }[] = [
  { name: 'major', weights: KK_MAJOR, bias: 0.0 },
  { name: 'minor', weights: KK_MINOR, bias: 0.0 },
  { name: 'harmonic minor', weights: [6.33, 2.4, 3.52, 5.38, 2.4, 3.53, 2.4, 4.85, 4.05, 2.3, 2.4, 4.15], bias: -0.02, charPc: 11, vsPc: 10 },
  { name: 'dorian', weights: [6.2, 2.3, 3.65, 5.15, 2.3, 3.7, 2.3, 4.85, 2.35, 4.25, 3.55, 2.3], bias: -0.02, charPc: 9, vsPc: 8 },
  { name: 'phrygian', weights: [6.2, 4.35, 2.3, 5.1, 2.3, 3.65, 2.3, 4.85, 3.9, 2.3, 3.55, 2.3], bias: -0.03, charPc: 1, vsPc: 2 },
  { name: 'lydian', weights: [6.25, 2.2, 3.55, 2.2, 4.45, 2.3, 4.25, 5.15, 2.25, 3.65, 2.2, 3.1], bias: -0.025, charPc: 6, vsPc: 5 },
  { name: 'mixolydian', weights: [6.25, 2.2, 3.55, 2.2, 4.45, 3.95, 2.3, 5.15, 2.25, 3.65, 4.1, 2.2], bias: -0.025, charPc: 10, vsPc: 11 },
];

interface StereoField { peak: number; sumL2: number; sumR2: number; sumLR: number }

interface DecodedAudio {
  field?: StereoField;
  left: Float32Array;
  right: Float32Array;
  sr: number;
  channels: number;
  fullDuration: number;
  seamJump: number;
  clipped: number;
}

function decodePcmWav(filePath: string, opts: ListenOptions): DecodedAudio | null {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let pos = 12;
  let fmt = 0, channels = 1, sr = 48000, bits = 16, dataOff = -1, dataLen = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && sz >= 16) {
      fmt = buf.readUInt16LE(pos + 8);
      channels = buf.readUInt16LE(pos + 10);
      sr = buf.readUInt32LE(pos + 12);
      bits = buf.readUInt16LE(pos + 22);
    } else if (id === 'data') {
      dataOff = pos + 8;
      dataLen = Math.min(sz, buf.length - dataOff);
      break;
    }
    pos += 8 + sz + (sz & 1);
  }
  if (dataOff < 0 || (fmt !== 1 && fmt !== 3) || ![16, 24, 32].includes(bits) || channels < 1) return null;
  const bytesPerSample = bits >> 3;
  const frameSize = bytesPerSample * channels;
  const totalFrames = Math.floor(dataLen / frameSize);
  const fullDuration = totalFrames / sr;
  const s0 = Math.max(0, Math.min(totalFrames, Math.floor((opts.startSec ?? 0) * sr)));
  const maxFrames = Math.floor((opts.maxSec ?? 180) * sr);
  const s1 = Math.max(s0, Math.min(totalFrames, opts.endSec !== undefined ? Math.ceil(opts.endSec * sr) : s0 + maxFrames));
  const n = s1 - s0;
  const left = new Float32Array(n);
  const right = channels > 1 ? new Float32Array(n) : left;
  let clipped = 0;
  const sampleAt = (frame: number, ch: number) => {
    const o = dataOff + (frame * channels + ch) * bytesPerSample;
    if (fmt === 3 && bits === 32) return buf.readFloatLE(o);
    if (bits === 16) return buf.readInt16LE(o) / 32768;
    if (bits === 24) {
      const v = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16);
      return (v & 0x800000 ? v | ~0xffffff : v) / 8388608;
    }
    return buf.readInt32LE(o) / 2147483648;
  };
  let field: StereoField | undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (fmt === 1 && bits === 24 && channels === 2) {
    // The byte preceding each 24-bit sample belongs to the header or the
    // previous sample. Discard it after one native unaligned signed load.
    let peak = 0, sumL2 = 0, sumR2 = 0, sumLR = 0;
    for (let i = 0, o = dataOff + s0 * 6 - 1; i < n; i++, o += 6) {
      const l = (view.getInt32(o, true) >> 8) / 8388608, r = (view.getInt32(o+3, true) >> 8) / 8388608;
      left[i] = l; right[i] = r;
      peak = Math.max(peak, Math.abs(l), Math.abs(r));
      sumL2 += l*l; sumR2 += r*r; sumLR += l*r;
      if (Math.abs(l) >= 0.999) clipped++; if (Math.abs(r) >= 0.999) clipped++;
    }
    field = { peak, sumL2, sumR2, sumLR };
  } else if (fmt === 1 && channels <= 2 && (bits === 16 || bits === 24)) {
    for (let c = 0; c < channels; c++) {
      const dest = c === 0 ? left : right;
      let o = dataOff + s0 * frameSize + c * bytesPerSample;
      if (bits === 16) {
        for (let i = 0; i < n; i++, o += frameSize) {
          const v = (buf[o] << 16 | buf[o + 1] << 24) / 2147483648;
          dest[i] = v; if (Math.abs(v) >= 0.999) clipped++;
        }
      } else {
        for (let i = 0; i < n; i++, o += frameSize) {
          const v = (buf[o] << 8 | buf[o + 1] << 16 | buf[o + 2] << 24) / 2147483648;
          dest[i] = v; if (Math.abs(v) >= 0.999) clipped++;
        }
      }
    }
  } else for (let i = 0; i < n; i++) {
    const l = sampleAt(s0 + i, 0);
    if (Math.abs(l) >= 0.999) clipped++;
    left[i] = l;
    if (channels > 1) {
      const r = sampleAt(s0 + i, 1);
      if (Math.abs(r) >= 0.999) clipped++;
      right[i] = r;
      for (let c = 2; c < channels; c++) {
        if (Math.abs(sampleAt(s0 + i, c)) >= 0.999) clipped++;
      }
    }
  }
  let seamJump = 0;
  if (n > 1) {
    for (let c = 0; c < channels; c++) {
      seamJump = Math.max(seamJump, Math.abs(sampleAt(s0, c) - sampleAt(s1 - 1, c)));
    }
  }
  return { left, right, sr, channels, fullDuration, seamJump, clipped, field };
}

function decodeViaFfmpeg(filePath: string, opts: ListenOptions): DecodedAudio {
  const sr = 48000;
  const args = ['-v', 'error'];
  if (opts.startSec !== undefined && opts.startSec > 0) args.push('-ss', String(opts.startSec));
  const dur = opts.endSec !== undefined ? Math.max(0.05, opts.endSec - (opts.startSec ?? 0)) : (opts.maxSec ?? 180);
  args.push('-t', String(dur), '-i', filePath, '-ac', '2', '-ar', String(sr), '-f', 'f32le', 'pipe:1');
  const r = spawnSync('ffmpeg', args, { windowsHide: true, timeout: 60_000, maxBuffer: 192 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout || r.stdout.length < 8) {
    throw new Error(`Could not decode audio file via WAV parser or ffmpeg: ${(r.stderr?.toString() ?? 'empty audio').trim().slice(0, 200)}`);
  }
  const n = Math.floor(r.stdout.byteLength / 8);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  let clipped = 0;
  for (let i = 0; i < n; i++) {
    const l = r.stdout.readFloatLE(i * 8);
    const rv = r.stdout.readFloatLE(i * 8 + 4);
    if (Math.abs(l) >= 0.999) clipped++;
    if (Math.abs(rv) >= 0.999) clipped++;
    left[i] = l;
    right[i] = rv;
  }
  const seamJump = n > 1 ? Math.max(Math.abs(left[0] - left[n - 1]), Math.abs(right[0] - right[n - 1])) : 0;
  return { left, right, sr, channels: 2, fullDuration: (opts.startSec ?? 0) + n / sr, seamJump, clipped };
}

interface Biquad { b0: number; b1: number; b2: number; a1: number; a2: number }

/** Exact ITU-R BS.1770-4 two-stage K-weighting filter for any sample rate. */
function kWeight(sr: number): [Biquad, Biquad] {
  // Stage 1: pre-filter high-shelf (+4 dB at high freq, f0 = 1681.974 Hz, Q = 0.707175).
  const db = 3.999843853973347;
  const f0 = 1681.974450955533;
  const Q = 0.7071752369554196;
  const K = Math.tan((Math.PI * f0) / sr);
  const Vh = Math.pow(10, db / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0s = 1 + K / Q + K * K;
  const shelf: Biquad = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0s,
    b1: (2 * (K * K - Vh)) / a0s,
    b2: (Vh - (Vb * K) / Q + K * K) / a0s,
    a1: (2 * (K * K - 1)) / a0s,
    a2: (1 - K / Q + K * K) / a0s,
  };
  // Stage 2: RLB high-pass (f0 = 38.135 Hz, Q = 0.500327).
  const f1 = 38.13547087602444;
  const Q1 = 0.5003270373238773;
  const K1 = Math.tan((Math.PI * f1) / sr);
  const a0h = 1 + K1 / Q1 + K1 * K1;
  const hp: Biquad = {
    b0: 1 / a0h,
    b1: -2 / a0h,
    b2: 1 / a0h,
    a1: (2 * (K1 * K1 - 1)) / a0h,
    a2: (1 - K1 / Q1 + K1 * K1) / a0h,
  };
  return [shelf, hp];
}

function stereoField(left: Float32Array, right: Float32Array): StereoField {
  let peak = 0, sumL2 = 0, sumR2 = 0, sumLR = 0;
  for (let i = 0; i < left.length; i++) {
    const l = left[i], r = right[i];
    peak = Math.max(peak, Math.abs(l), Math.abs(r));
    sumL2 += l*l; sumR2 += r*r; sumLR += l*r;
  }
  return { peak, sumL2, sumR2, sumLR };
}

function detectClicks(left: Float32Array, right: Float32Array, sr: number, startSec: number) {
  const win = Math.max(32, Math.round(0.002 * sr));
  const clickDetails: AudioAnalysis['clickDetails'] = [];
  let clicks = 0;
  for (let i = win; i + win < left.length; i++) {
    const dl = Math.abs(left[i] - left[i-1]), dr = Math.abs(right[i] - right[i-1]);
    if (dl <= 0.14 && dr <= 0.14) continue;
    const ch = dl >= dr ? left : right, step = Math.max(dl, dr);
    let local = 0;
    for (let j = Math.max(1, i-win); j < i+win; j += 2) if (j !== i && j !== i-1) local += Math.abs(ch[j] - ch[j-1]);
    if (step > (local / (win-1) + 1e-6) * 15) {
      clicks++;
      if (clickDetails.length < 6) clickDetails.push({ timeSec: +(startSec + i/sr).toFixed(3), sample: Math.round(startSec*sr) + i, step: +step.toFixed(3) });
      i += win;
    }
  }
  return { clicks, clickDetails };
}

// Integrate overlapped K-weighted and raw windows with prefixes at both edges.
function meterChannel(ch: Float32Array, [s, h]: [Biquad, Biquad], hop: number, blk: number,
  startsK: Float64Array, startsRaw: Float64Array, endK: Float64Array, endRaw: Float64Array) {
  const count = startsK.length, n = ch.length;
  let k = 0, raw = 0, i = 0, a = 0, b = 0, z1 = 0, z2 = 0, z3 = 0, z4 = 0;
  while (b < count) {
    const next = Math.min(a < count ? a * hop : n, b * hop + blk, n);
    for (; i < next; i++) {
      const v = ch[i], f = s.b0 * v + z1;
      z1 = s.b1*v - s.a1*f + z2 + 1e-30; z2 = s.b2*v - s.a2*f;
      const y = h.b0 * f + z3;
      z3 = h.b1*f - h.a1*y + z4 + 1e-30; z4 = h.b2*f - h.a2*y;
      k += y*y; raw += v*v;
    }
    if (a < count && i === a * hop) { startsK[a] += k; startsRaw[a++] += raw; }
    while (b < count && i === Math.min(n, b * hop + blk)) { endK[b] += k; endRaw[b++] += raw; }
  }
}

function decimate(left: Float32Array, right: Float32Array, ds: number, sr: number) {
  if (ds === 1 && left === right) return left;
  const x = new Float32Array(Math.floor(left.length / ds));
  if (ds === 1) {
    for (let i = 0; i < x.length; i++) x[i] = 0.5 * (left[i] + right[i]);
    return x;
  }
  const a = lowpassBiquad(sr / ds * 0.42, sr, 0.541), b = lowpassBiquad(sr / ds * 0.42, sr, 1.307);
  let z1 = 0, z2 = 0, z3 = 0, z4 = 0;
  for (let i = 0, j = 0; j < x.length; j++) {
    for (let k = 0; k < ds; k++) {
      const v = Math.fround(0.5 * (left[i] + right[i++])), f = a.b0*v + z1;
      z1 = a.b1*v - a.a1*f + z2 + 1e-30; z2 = a.b2*v - a.a2*f;
      const y = b.b0*f + z3;
      z3 = b.b1*f - b.a1*y + z4 + 1e-30; z4 = b.b2*f - b.a2*y;
      if (!k) x[j] = y;
    }
  }
  return x;
}

function lowpassBiquad(freq: number, sr: number, q = 0.7071): Biquad {
  const w = (2 * Math.PI * Math.min(freq, sr * 0.45)) / sr;
  const c = Math.cos(w), s = Math.sin(w), al = s / (2 * q), a0 = 1 + al;
  return { b0: ((1 - c) / 2) / a0, b1: (1 - c) / a0, b2: ((1 - c) / 2) / a0, a1: (-2 * c) / a0, a2: (1 - al) / a0 };
}

interface FftTable { rev: Uint32Array; cos: Float64Array; sin: Float64Array }
const fftTables = new Map<number, FftTable>();
function fftTable(n: number): FftTable {
  let t = fftTables.get(n);
  if (!t) {
    const rev = new Uint32Array(n), cos = new Float64Array(n), sin = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      rev[i] = (rev[i >> 1] >> 1) | ((i & 1) * (n >> 1));
      cos[i] = Math.cos(-2 * Math.PI * i / n); sin[i] = Math.sin(-2 * Math.PI * i / n);
    }
    t = { rev, cos, sin }; fftTables.set(n, t);
  }
  return t;
}

// Real-input FFT: pack even/odd samples into half as many complex butterflies.
// Window and bit-reverse on load; reconstruct positive-frequency bins only.
function fftRadix2(n: number) {
  const half = n >> 1, initialPair = Math.log2(half) % 2 === 1;
  const { rev } = fftTable(half), { cos, sin } = fftTable(n);
  const hann = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
  const re = new Float64Array(half), im = new Float64Array(half), mag = new Float64Array(half);
  return (x: Float32Array, start: number, power = false) => {
    let h = 1;
    if (initialPair) {
      for (let i = 0; i < half; i += 2) {
        const j = rev[i]*2, k = j + half;
        const ar = x[start+j]*hann[j], ai = x[start+j+1]*hann[j+1];
        const br = x[start+k]*hann[k], bi = x[start+k+1]*hann[k+1];
        re[i] = ar+br; im[i] = ai+bi; re[i+1] = ar-br; im[i+1] = ai-bi;
      }
      h = 2;
    } else {
      for (let i = 0; i < half; i++) {
        const j = rev[i]*2;
        re[i] = x[start+j]*hann[j]; im[i] = x[start+j+1]*hann[j+1];
      }
    }
    // Fuse pairs of radix-2 stages. Binary reversal places legs 1 and 2
    // in swapped order; there is no second permutation or intermediate store.
    for (; h < half; h *= 4) {
      const len = 4*h, stride = n / len;
      // One twiddle triplet per column, reused by every group in the stage.
      for (let j = 0, k = 0; j < h; j++, k += stride) {
        const c1 = cos[k], s1 = sin[k], c2 = cos[2*k], s2 = sin[2*k], c3 = cos[3*k], s3 = sin[3*k];
        for (let a = j; a < half; a += len) {
          const c = a+h, b = c+h, d = b+h;
          const br = re[b]*c1 - im[b]*s1, bi = im[b]*c1 + re[b]*s1;
          const cr = re[c]*c2 - im[c]*s2, ci = im[c]*c2 + re[c]*s2;
          const dr = re[d]*c3 - im[d]*s3, di = im[d]*c3 + re[d]*s3;
          const er = re[a]+cr, ei = im[a]+ci, fr = re[a]-cr, fi = im[a]-ci;
          const gr = br+dr, gi = bi+di, hr = br-dr, hi = bi-di;
          re[a] = er+gr; im[a] = ei+gi; re[c] = fr+hi; im[c] = fi-hr;
          re[b] = er-gr; im[b] = ei-gi; re[d] = fr-hi; im[d] = fi+hr;
        }
      }
    }
    for (let k = 1, j = half - 1; k <= j; k++, j--) {
      const dr = re[k] - re[j], si = im[k] + im[j];
      const er = re[k] + re[j], ei = im[k] - im[j];
      const fr = sin[k]*dr + cos[k]*si, fi = sin[k]*si - cos[k]*dr;
      const a = ((er+fr)*(er+fr) + (ei+fi)*(ei+fi)) * 0.25;
      const b = ((er-fr)*(er-fr) + (ei-fi)*(ei-fi)) * 0.25;
      mag[k] = power ? a : Math.sqrt(a); mag[j] = power ? b : Math.sqrt(b);
    }
    return mag;
  };
}

function corr(a: number[], b: number[]): number {
  const ma = a.reduce((s, x) => s + x, 0) / a.length;
  const mb = b.reduce((s, x) => s + x, 0) / b.length;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) {
    const xa = a[i] - ma, xb = b[i] - mb;
    num += xa * xb; da += xa * xa; db += xb * xb;
  }
  return num / Math.sqrt(Math.max(1e-12, da * db));
}

function scoreKeys(chromaRaw: number[], cadenceChroma?: number[]): { name: string; r: number }[] {
  const maxC = Math.max(1e-9, ...chromaRaw);
  const chroma = chromaRaw.map((v) => v / maxC);
  const cadMax = cadenceChroma ? Math.max(1e-9, ...cadenceChroma) : 1;
  const cad = cadenceChroma ? cadenceChroma.map((v) => v / cadMax) : null;
  const scores: { name: string; r: number }[] = [];
  for (let root = 0; root < 12; root++) {
    const rot = Array.from({ length: 12 }, (_, i) => chroma[(root + i) % 12]);
    const tonicBoost = cad ? (cad[root] * 0.09 + cad[(root + 7) % 12] * 0.03) : 0;
    for (const prof of MODE_PROFILES) {
      let sc = corr(rot, prof.weights) + prof.bias + tonicBoost;
      if (prof.charPc !== undefined && prof.vsPc !== undefined) {
        const diff = rot[prof.charPc] - rot[prof.vsPc];
        if (diff < 0.08) sc -= 0.07;
        else sc += Math.min(0.055, diff * 0.08);
      }
      scores.push({ name: `${PC_NAMES[root]} ${prof.name}`, r: sc });
    }
  }
  scores.sort((a, b) => b.r - a.r);
  return scores;
}

function onsetFlux(x: Float32Array, aSr: number) {
  // Pass 1: High-temporal-resolution onset flux (~16.7 ms hop = 60 fps) for accurate slow and fast BPM tracking.
  const rFftN = 1024;
  const rHop = Math.max(128, Math.round(0.0167 * aSr));
  const rhythmFFT = fftRadix2(rFftN), prevRMag = new Float64Array(rFftN / 2);
  const flux: number[] = [];
  const weights = Float64Array.from(prevRMag, (_, k) => (k*aSr/rFftN >= 120 && k*aSr/rFftN <= 3600) ? 1.2 : 0.7);
  for (let start = 0; start + rFftN <= x.length; start += rHop) {
    const mag = rhythmFFT(x, start), half = mag.length;
    let fl = 0;
    for (let k = 2; k < half; k++) {
      const m = mag[k];
      if (start && m > prevRMag[k]) {
        fl += (m - prevRMag[k]) * weights[k];
      }
      prevRMag[k] = m;
    }
    flux.push(Math.log1p(fl * 6));
  }
  return { flux, rHop };
}

function harmonicFrames(x: Float32Array, aSr: number, opts: ListenOptions) {
  // Pass 2: High-frequency-resolution STFT (4096-pt -> 2.93 Hz/bin) for bass-resolved chroma, chords, spectrogram & predominant melody F0.
  const hFftN = 4096;
  const hHop = Math.max(480, Math.round(0.08 * aSr)); // ~80 ms hop (12.5 fps)
  const harmonyFFT = fftRadix2(hFftN);
  const chromaTotal = new Array<number>(12).fill(0);
  const frameChroma: number[][] = [];
  const frameBassChroma: number[][] = [];
  const frameSpec: number[][] = [];
  const rawContour: { timeSec: number; midi: number; hz: number; score: number }[] = [];
  const logBins = 32;
  const fMin = 55, fMax = Math.min(5500, aSr * 0.46);

  const kLo = Math.max(2, Math.ceil(55 * hFftN / aSr)), kHi = Math.min(hFftN / 2 - 2, Math.floor(2400 * hFftN / aSr));
  const pitchClass = new Uint8Array(kHi + 1), detuning = new Float64Array(kHi + 1);
  for (let k = kLo; k <= kHi; k++) {
    const midi = 69 + 12 * Math.log2(k * aSr / (hFftN * 440));
    pitchClass[k] = Math.round(midi) % 12; detuning[k] = Math.abs(midi - Math.round(midi));
  }
  const specBands = Array.from({ length: logBins }, (_, b) => [
    Math.max(1, Math.floor(fMin * (fMax / fMin) ** (b / logBins) * hFftN / aSr)),
    Math.min(hFftN / 2 - 1, Math.ceil(fMin * (fMax / fMin) ** ((b + 1) / logBins) * hFftN / aSr)),
  ]);
  const harmonicBins = Array.from({ length: 37 }, (_, i) => {
    const bin = 440 * 2 ** ((i + 55 - 69) / 12) * hFftN / aSr;
    return Array.from({ length: 6 }, (_, h) => Math.round(bin * (h || 0.5)));
  });
  const harmonicWeights = Array.from({ length: 6 }, (_, h) => h ** -0.72);
  for (let start = 0, fIdx = 0; start + hFftN <= x.length; start += hHop, fIdx++) {
    const mag = harmonyFFT(x, start), half = mag.length;
    const chr = new Array<number>(12).fill(0);
    const bChr = new Array<number>(12).fill(0);
    for (let k = kLo; k <= kHi; k++) {
      const m = mag[k];
      const hzRaw = (k * aSr) / hFftN;
      let pc = pitchClass[k], detune = detuning[k];
      // Parabolic peak refinement for crisp low-register pitch-class mapping.
      let hz = hzRaw;
      if (m > mag[k - 1] && m >= mag[k + 1]) {
        const denom = mag[k - 1] - 2 * m + mag[k + 1];
        const delta = Math.abs(denom) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (mag[k - 1] - mag[k + 1]) / denom)) : 0;
        hz = ((k + delta) * aSr) / hFftN;
        const midi = 69 + 12 * Math.log2(hz / 440);
        pc = Math.round(midi) % 12; detune = Math.abs(midi - Math.round(midi));
      }
      if (detune < 0.34) {
        const w = m * (1 - detune * 2.0);
        chr[pc] += w;
        chromaTotal[pc] += w;
        if (hz <= 270) bChr[pc] += w;
      }
    }
    frameChroma.push(chr);
    frameBassChroma.push(bChr);

    const bins = new Array<number>(logBins).fill(-80);
    for (let b = 0; b < logBins; b++) {
      const k0 = specBands[b][0], k1 = specBands[b][1];
      let mx = 0;
      for (let k = k0; k <= k1; k++) if (mag[k] > mx) mx = mag[k];
      bins[b] = +(20 * Math.log10(mx / (hFftN * 0.25) + 1e-6)).toFixed(1);
    }
    frameSpec.push(bins);

    // Lead-focused predominant F0 salience every ~160 ms (every 2 frames) with subharmonic octave guard.
    if (fIdx % 2 === 0) {
      let bestMidi = -1, bestScore = 0, tot = 0;
      for (let k = 12; k < half; k++) tot += mag[k];
      if (tot > 0.12) {
        for (let m = 55; m <= 91; m++) {
          const bins = harmonicBins[m - 55], b1 = bins[1];
          if (b1 < 2 || b1 >= half - 2) continue;
          const fund = Math.max(mag[b1 - 1], mag[b1], mag[b1 + 1]);
          let sc = fund * 1.15;
          for (let h = 2; h <= 5; h++) {
            const bin = bins[h];
            if (bin > 1 && bin < half - 1) sc += Math.max(mag[bin - 1], mag[bin], mag[bin + 1]) * harmonicWeights[h];
          }
          // Penalize selecting the 2nd harmonic of a loud lower note when fundamental below is stronger.
          const subBin = bins[0];
          if (subBin > 2 && subBin < half - 1) {
            const subE = Math.max(mag[subBin - 1], mag[subBin], mag[subBin + 1]);
            if (subE > fund * 1.35) sc *= 0.72;
          }
          // Gentle melodic register preference around C4-E6 (MIDI 60-88).
          const regW = m >= 60 && m <= 88 ? 1.12 : 0.92;
          sc *= regW;
          if (sc > bestScore) {
            bestScore = sc;
            bestMidi = m;
          }
        }
        if (bestMidi >= 0 && bestScore > tot * 0.045) {
          rawContour.push({
            timeSec: +((opts.startSec ?? 0) + (start + hFftN / 2) / aSr).toFixed(2),
            midi: bestMidi,
            hz: +(440 * Math.pow(2, (bestMidi - 69) / 12)).toFixed(1),
            score: bestScore,
          });
        }
      }
    }
  }

  // 3-point median octave-glitch filter on melody F0 contour.
  const contour: { timeSec: number; midi: number; hz: number }[] = rawContour.map((pt, i) => {
    let midi = pt.midi;
    if (i > 0 && i + 1 < rawContour.length) {
      const prev = rawContour[i - 1].midi;
      const next = rawContour[i + 1].midi;
      if (Math.abs(prev - next) <= 3 && Math.abs(midi - prev) >= 10) midi = Math.round((prev + next) / 2);
    }
    return { timeSec: pt.timeSec, midi, hz: +(440 * Math.pow(2, (midi - 69) / 12)).toFixed(1) };
  });
  return { chromaTotal, frameChroma, frameBassChroma, frameSpec, contour, hHop };
}

export function analyzeAudioFile(filePath: string, opts: ListenOptions = {}): AudioAnalysis {
  const dec = decodePcmWav(filePath, opts) ?? decodeViaFfmpeg(filePath, opts);
  const { left, right, sr, channels, fullDuration, seamJump, clipped } = dec;
  const n = left.length;
  const dur = n / sr;
  const isStereo = channels > 1 && right !== left;
  const { peak, sumL2, sumR2, sumLR } = dec.field ?? stereoField(left, right);
  const { clicks, clickDetails } = detectClicks(left, right, sr, opts.startSec ?? 0);
  const blk = Math.max(1, Math.floor(0.4 * sr)), hopRms = Math.max(1, Math.floor(0.1 * sr));
  const count = Math.floor(n / hopRms), startsK = new Float64Array(count), startsRaw = new Float64Array(count);
  const endK = new Float64Array(count), endRaw = new Float64Array(count), weights = kWeight(sr);
  meterChannel(left, weights, hopRms, blk, startsK, startsRaw, endK, endRaw);
  if (isStereo) meterChannel(right, weights, hopRms, blk, startsK, startsRaw, endK, endRaw);
  const peakDb = +(20 * Math.log10(peak + 1e-12)).toFixed(2);
  const seamDb = +(20 * Math.log10(seamJump + 1e-12)).toFixed(1);
  const rmsPower = isStereo ? (sumL2 + sumR2) / Math.max(1, 2 * n) : sumL2 / Math.max(1, n);
  const crestDb = +(peakDb - 10 * Math.log10(rmsPower + 1e-12)).toFixed(1);
  const phaseCorr = isStereo ? +(sumLR / Math.sqrt(Math.max(1e-18, sumL2 * sumR2))).toFixed(2) : 1;
  const sumM2 = Math.max(0, (sumL2 + sumR2 + 2 * sumLR) * 0.25);
  const sumS2 = Math.max(0, (sumL2 + sumR2 - 2 * sumLR) * 0.25);
  const widthDb = isStereo ? +(10 * Math.log10((sumS2 + 1e-12) / (sumM2 + 1e-12))).toFixed(1) : -60;
  const balanceDb = isStereo ? +(10 * Math.log10((sumR2 + 1e-12) / (sumL2 + 1e-12))).toFixed(2) : 0;

  // Build analysis mono safely: if antiphase (L ≈ -R), use left channel so spectral/melodic analysis does not cancel out.
  const monoRight = phaseCorr < -0.5 ? left : right;

  const blocksPower: number[] = [];
  const envelopeDb: number[] = [];
  const silences: [number, number][] = [];
  let silStart: number | null = null;
  for (let i = 0; i + hopRms <= n; i += hopRms) {
    const len = Math.min(blk, n - i);
    const b = i / hopRms, sK = endK[b] - startsK[b], sRaw = (endRaw[b] - startsRaw[b]) / (isStereo ? 2 : 1);
    const pK = sK / len;
    const db = -0.691 + 10 * Math.log10(pK + 1e-12);
    blocksPower.push(pK);
    envelopeDb.push(+db.toFixed(1));
    const rawDb = 10 * Math.log10(sRaw / len + 1e-12);
    const t = (opts.startSec ?? 0) + i / sr;
    if (rawDb < -55) {
      if (silStart === null) silStart = t;
    } else if (silStart !== null) {
      if (t - silStart >= 0.35) silences.push([+silStart.toFixed(2), +t.toFixed(2)]);
      silStart = null;
    }
  }
  if (silStart !== null && (opts.startSec ?? 0) + dur - silStart >= 0.35) {
    silences.push([+silStart.toFixed(2), +((opts.startSec ?? 0) + dur).toFixed(2)]);
  }
  const activeBlocks = blocksPower.filter((b) => -0.691 + 10 * Math.log10(b + 1e-12) > -70);
  const ungated = activeBlocks.length ? activeBlocks.reduce((a, b) => a + b, 0) / activeBlocks.length : 0;
  const gated = activeBlocks.filter((b) => b >= ungated * 0.1);
  const lufs = gated.length ? +(-0.691 + 10 * Math.log10(gated.reduce((a, b) => a + b, 0) / gated.length + 1e-12)).toFixed(1) : -70;

  // 3-second short-term LUFS for LRA (EBU R128 95th - 10th) and 4-quarter dynamic arc.
  const stWin = Math.min(30, Math.max(4, blocksPower.length));
  const shortTerm: number[] = [];
  for (let i = 0; i + stWin <= blocksPower.length; i += 2) {
    let s = 0;
    for (let j = 0; j < stWin; j++) s += blocksPower[i + j];
    const lv = -0.691 + 10 * Math.log10(s / stWin + 1e-12);
    if (lv > -65) shortTerm.push(lv);
  }
  shortTerm.sort((a, b) => a - b);
  const rangeDb = shortTerm.length >= 4
    ? +(shortTerm[Math.floor(shortTerm.length * 0.95)] - shortTerm[Math.floor(shortTerm.length * 0.1)]).toFixed(1)
    : 0;
  const sectionLufs: number[] = [];
  if (blocksPower.length >= 8) {
    for (let q = 0; q < 4; q++) {
      const q0 = Math.floor((q * blocksPower.length) / 4);
      const q1 = Math.floor(((q + 1) * blocksPower.length) / 4);
      const slice = blocksPower.slice(q0, q1).filter((b) => -0.691 + 10 * Math.log10(b + 1e-12) > -68);
      if (slice.length) {
        const avg = slice.reduce((a, b) => a + b, 0) / slice.length;
        sectionLufs.push(+(-0.691 + 10 * Math.log10(avg + 1e-12)).toFixed(1));
      }
    }
  }

  // Full-bandwidth 4096-point FFT at native sample rate (zero decimation aliasing) for 7-band mastering spectrum & high-band noise flatness.
  const fullN = 4096;
  let eSub = 0, eBass = 0, eBody = 0, eLowMid = 0, eCore = 0, ePres = 0, eGlare = 0, eSparkle = 0, eHighAir = 0, eAir4k = 0;
  let wFreq = 0, wMag = 0;
  let flatSum = 0, flatCnt = 0;
  let sumWarmEar = 0, sumGlareEar = 0, sumWeightedBark = 0, sumEarMag = 0;
  const frameHfFlat: number[] = [];
  const frameHfPct: number[] = [];
  const frameEarGlareDb: number[] = [];
  if (n >= fullN) {
    const psyBins = buildPsychoacousticBins(fullN, sr);
    const hopFull = Math.max(2048, Math.floor((n - fullN) / 140));
    const fftL = fftRadix2(fullN), fftR = isStereo ? fftRadix2(fullN) : fftL;
    const half = fullN >> 1;
    for (let s = 0; s + fullN <= n; s += hopFull) {
      const lp = fftL(left, s, true), rp = isStereo ? fftR(right, s, true) : lp;
      let hfLogSum = 0, hfLinSum = 0, hfBins = 0, fTot = 0, fAir7k = 0;
      let fWarmEar = 0, fGlareEar = 0;
      for (let k = 1; k < half; k++) {
        const e = 0.5 * (lp[k] + rp[k]);
        const m = Math.sqrt(e);
        const hz = (k * sr) / fullN;
        const earE = e * psyBins.earPowerWeight[k];
        const earM = Math.sqrt(earE);
        if (psyBins.isWarmCore[k]) { sumWarmEar += earE; fWarmEar += earE; }
        else if (psyBins.isEarGlare[k]) { sumGlareEar += earE; fGlareEar += earE; }
        sumWeightedBark += earM * psyBins.zwickerWeight[k] * psyBins.bark[k];
        sumEarMag += earM;
        fTot += e;
        if (hz >= 7000) fAir7k += e;
        if (hz < 80) eSub += e;
        else if (hz < 250) eBass += e;
        else if (hz < 600) eBody += e;
        else if (hz < 2200) eCore += e;
        else if (hz < 4500) eGlare += e;
        else if (hz < 8000) eSparkle += e;
        else eHighAir += e;
        if (hz >= 250 && hz < 800) eLowMid += e;
        if (hz >= 800 && hz < 4000) ePres += e;
        if (hz >= 4000) eAir4k += e;
        wFreq += hz * m;
        wMag += m;
        if (hz >= 6500 && hz <= Math.min(16500, sr * 0.46)) {
          hfLogSum += Math.log(e + 1e-18);
          hfLinSum += e;
          hfBins++;
        }
      }
      if (fTot > 1e-5 && fWarmEar > 1e-12 && fGlareEar > 1e-15) {
        frameEarGlareDb.push(10 * Math.log10(fGlareEar / fWarmEar));
      }
      if (hfBins > 8 && hfLinSum > 1e-9 && fTot > 1e-6) {
        const gm = Math.exp(hfLogSum / hfBins);
        const am = hfLinSum / hfBins;
        const fl = Math.min(1, gm / Math.max(1e-18, am));
        flatSum += fl;
        flatCnt++;
        frameHfFlat.push(fl);
        frameHfPct.push((100 * fAir7k) / fTot);
      }
    }
  }
  const psycho = finalizePsychoacoustics(sumWarmEar, sumGlareEar, sumWeightedBark, sumEarMag, frameEarGlareDb);
  const highFlatness = flatCnt > 0 ? +(flatSum / flatCnt).toFixed(2) : 0;
  frameHfFlat.sort((a, b) => a - b);
  frameHfPct.sort((a, b) => a - b);
  const peakHighFlatness = frameHfFlat.length ? +frameHfFlat[Math.floor(frameHfFlat.length * 0.92)].toFixed(2) : 0;
  const peakAir7kPct = frameHfPct.length ? +frameHfPct[Math.floor(frameHfPct.length * 0.92)].toFixed(2) : 0;

  // Anti-aliased downsampling to ~12 kHz (cascaded 4th-order Butterworth lowpass before decimation) for precision rhythm, chroma, chords & F0.
  const targetSr = 12000;
  const ds = Math.max(1, Math.round(sr / targetSr));
  const aSr = sr / ds;
  const x = decimate(left, monoRight, ds, sr);

  const { flux, rHop } = onsetFlux(x, aSr);
  const { chromaTotal, frameChroma, frameBassChroma, frameSpec, contour, hHop } = harmonicFrames(x, aSr, opts);

  return finishAnalysis({
    opts, dur: +(opts.endSec !== undefined || opts.startSec !== undefined ? dur : fullDuration).toFixed(2),
    sr, channels, lufs, peakDb, rangeDb, crestDb, sectionLufs, clipped, clicks, clickDetails, seamDb, silences,
    stereo: { widthDb, phaseCorr, balanceDb },
    eSub, eBass, eBody, eLowMid, eCore, ePres, eGlare, eSparkle, eHighAir, eAir4k, highFlatness, peakHighFlatness, peakAir7kPct, wFreq, wMag, psycho,
    chromaTotal, frameChroma, frameBassChroma, frameSpec, flux, fluxHopSec: rHop / aSr, hHopSec: hHop / aSr, contour, envelopeDb,
  });
}

function finishAnalysis(p: {
  opts: ListenOptions; dur: number; sr: number; channels: number; lufs: number; peakDb: number; rangeDb: number; crestDb: number; sectionLufs: number[];
  clipped: number; clicks: number; clickDetails: { timeSec: number; sample: number; step: number }[]; seamDb: number; silences: [number, number][];
  stereo: { widthDb: number; phaseCorr: number; balanceDb: number };
  eSub: number; eBass: number; eBody: number; eLowMid: number; eCore: number; ePres: number; eGlare: number; eSparkle: number; eHighAir: number; eAir4k: number; highFlatness: number; peakHighFlatness: number; peakAir7kPct: number;
  wFreq: number; wMag: number; psycho: PsychoacousticMetrics; chromaTotal: number[]; frameChroma: number[][]; frameBassChroma: number[][]; frameSpec: number[][];
  flux: number[]; fluxHopSec: number; hHopSec: number; contour: { timeSec: number; midi: number; hz: number }[]; envelopeDb: number[];
}): AudioAnalysis {
  const eTot = Math.max(1e-12, p.eSub + p.eBass + p.eBody + p.eCore + p.eGlare + p.eSparkle + p.eHighAir);
  const pct = (v: number) => Math.round((1000 * v) / eTot) / 10;
  const centroidHz = p.wMag > 0 ? Math.round(p.wFreq / p.wMag) : 0;

  const detailBandsPct = {
    sub: pct(p.eSub),
    bass: pct(p.eBass),
    body: pct(p.eBody),
    core: pct(p.eCore),
    glare: pct(p.eGlare),
    sparkle: pct(p.eSparkle),
    highAir: pct(p.eHighAir),
  };
  const bandsPct = {
    sub: detailBandsPct.sub,
    bass: detailBandsPct.bass,
    lowMid: pct(p.eLowMid),
    presence: pct(p.ePres),
    air: pct(p.eAir4k),
  };

  // High-resolution adaptive onset picking + neutral-prior tempo autocorrelation with 2:1 / 3:2 comb disambiguation.
  const winLoc = Math.max(5, Math.round(0.35 / p.fluxHopSec));
  const novel: number[] = new Array(p.flux.length).fill(0);
  for (let i = 0; i < p.flux.length; i++) {
    let s = 0, c = 0;
    for (let j = Math.max(0, i - winLoc); j <= Math.min(p.flux.length - 1, i + winLoc); j++) { s += p.flux[j]; c++; }
    novel[i] = Math.max(0, p.flux[i] - (s / Math.max(1, c)) * 1.05);
  }
  const meanNov = novel.length ? novel.reduce((a, b) => a + b, 0) / novel.length : 0;
  const onsetFrames: number[] = [];
  const minGap = Math.max(2, Math.round(0.08 / p.fluxHopSec));
  for (let i = 1; i + 1 < novel.length; i++) {
    if (novel[i] > Math.max(0.04, meanNov * 2.1) && novel[i] >= novel[i - 1] && novel[i] >= novel[i + 1]) {
      if (!onsetFrames.length || i - onsetFrames[onsetFrames.length - 1] >= minGap) onsetFrames.push(i);
    }
  }
  const onsetRate = p.dur > 0 ? +(onsetFrames.length / p.dur).toFixed(2) : 0;

  let bestBpm = 120, bestAc = 0, acSum = 0, acCnt = 0;
  if (novel.length >= 60) {
    const acAt = (lag: number) => {
      const i0 = Math.floor(lag);
      const frac = lag - i0;
      if (i0 < 2 || i0 + 1 >= novel.length - 4) return 0;
      let s0 = 0, s1 = 0;
      const len = novel.length - i0 - 1;
      for (let i = 0; i < len; i++) {
        s0 += novel[i] * novel[i + i0];
        s1 += novel[i] * novel[i + i0 + 1];
      }
      return ((1 - frac) * s0 + frac * s1) / len;
    };
    const rawScores = new Map<number, number>();
    for (let bpm = 58; bpm <= 186; bpm += 1) {
      const lag = (60 / bpm) / p.fluxHopSec;
      if (lag < 4 || lag >= novel.length - 6) continue;
      // Score beat period + bar-level reinforcement (2x and 3x for duple/triple meters) with gentle flat prior across 70-155 bpm.
      const raw = acAt(lag) + 0.42 * acAt(lag * 2) + 0.22 * acAt(lag * 3) + 0.16 * acAt(lag * 4);
      rawScores.set(bpm, raw);
      const prior = bpm >= 70 && bpm <= 156 ? 1.0 : Math.exp(-0.5 * Math.pow((bpm < 70 ? (70 - bpm) : (bpm - 156)) / 36, 2));
      const sc = raw * (0.86 + 0.14 * prior);
      acSum += sc;
      acCnt++;
      if (sc > bestAc) {
        bestAc = sc;
        bestBpm = bpm;
      }
    }
    // Disambiguate 2:1 / 1:2 tempo octaves toward natural musical pulse (74-148 bpm) and 3:2 triplet aliases.
    if (bestBpm <= 74 && bestBpm * 2 <= 160) {
      const doubleRaw = rawScores.get(bestBpm * 2) ?? 0;
      const halfRaw = rawScores.get(bestBpm) ?? 1;
      if (doubleRaw >= halfRaw * 0.68) bestBpm *= 2;
    } else if (bestBpm >= 146) {
      const halfBpm = Math.round(bestBpm / 2);
      const halfRaw = rawScores.get(halfBpm) ?? 0;
      const curRaw = rawScores.get(bestBpm) ?? 1;
      if (halfBpm >= 68 && halfRaw >= curRaw * 0.8 && onsetRate < 4.8) bestBpm = halfBpm;
    } else if (bestBpm >= 104 && bestBpm <= 148 && onsetRate < 3.6) {
      const subTwoThirds = Math.round((bestBpm * 2) / 3);
      const subRaw = rawScores.get(subTwoThirds) ?? 0;
      const curRaw = rawScores.get(bestBpm) ?? 1;
      if (subTwoThirds >= 66 && subRaw >= curRaw * 0.86) bestBpm = subTwoThirds;
    }
  }
  const bpmConfidence = acCnt > 0 && bestAc > 0 ? +Math.min(0.99, Math.max(0.1, 1 - (acSum / acCnt) / (bestAc * 1.4))).toFixed(2) : 0.2;

  // Modal key detection (major/minor/harmonic minor/dorian/phrygian/lydian/mixolydian) + half-to-half modulation detection.
  const maxC = Math.max(1e-9, ...p.chromaTotal);
  const chroma = p.chromaTotal.map((v) => +(v / maxC).toFixed(3));
  const tailStart = Math.max(0, Math.floor(p.frameChroma.length * 0.84));
  const tailChroma = new Array<number>(12).fill(0);
  for (let f = tailStart; f < p.frameChroma.length; f++) {
    for (let c = 0; c < 12; c++) tailChroma[c] += p.frameChroma[f][c] + p.frameBassChroma[f][c] * 1.5;
  }
  const keyScores = scoreKeys(p.chromaTotal, tailChroma);
  const key = keyScores[0]?.name ?? 'C major';
  const altKey = keyScores[1]?.name ?? 'A minor';
  const keyConfidence = +Math.max(0, Math.min(0.99, keyScores[0]?.r ?? 0)).toFixed(2);

  let modulation: string | undefined;
  if (p.frameChroma.length >= 40) {
    const mid = Math.floor(p.frameChroma.length / 2);
    const c1 = new Array<number>(12).fill(0);
    const c2 = new Array<number>(12).fill(0);
    for (let f = 0; f < mid; f++) for (let c = 0; c < 12; c++) c1[c] += p.frameChroma[f][c];
    for (let f = mid; f < p.frameChroma.length; f++) for (let c = 0; c < 12; c++) c2[c] += p.frameChroma[f][c];
    const k1 = scoreKeys(c1)[0];
    const k2 = scoreKeys(c2, tailChroma)[0];
    if (k1 && k2 && k1.name !== k2.name && k1.r > 0.62 && k2.r > 0.62) {
      modulation = `${k1.name} -> ${k2.name}`;
    }
  }

  // Bass-weighted penalized chord timeline (~2 beats or ~1.2 s windows) with 1-window glitch smoothing.
  const winSec = Math.max(0.9, Math.min(1.8, (60 / Math.max(60, bestBpm)) * 2));
  const winFrames = Math.max(4, Math.round(winSec / p.hHopSec));
  const rawChords: { timeSec: number; endSec: number; symbol: string }[] = [];
  for (let f = 0; f < p.frameChroma.length; f += winFrames) {
    const endF = Math.min(p.frameChroma.length, f + winFrames);
    const sum = new Array<number>(12).fill(0);
    const bass = new Array<number>(12).fill(0);
    for (let k = f; k < endF; k++) {
      for (let c = 0; c < 12; c++) {
        sum[c] += p.frameChroma[k][c];
        bass[c] += p.frameBassChroma[k][c];
      }
    }
    const peakC = Math.max(...sum);
    const totC = sum.reduce((a, b) => a + b, 0) + 1e-9;
    const bassPeak = Math.max(...bass, 1e-9);
    let sym = 'N.C.';
    if (peakC > 0.05) {
      let bestSc = -1e9;
      for (let r = 0; r < 12; r++) {
        for (const [qual, pcs] of [
          ['', [0, 4, 7]],
          ['m', [0, 3, 7]],
          ['7', [0, 4, 7, 10]],
          ['maj7', [0, 4, 7, 11]],
          ['m7', [0, 3, 7, 10]],
          ['dim', [0, 3, 6]],
        ] as const) {
          const inSet = new Set(pcs.map((i) => (r + i) % 12));
          let inE = 0, outE = 0;
          for (let c = 0; c < 12; c++) {
            if (inSet.has(c)) inE += sum[c];
            else outE += sum[c];
          }
          const rootNorm = sum[r] / totC;
          const bassBoost = (bass[r] / bassPeak) * 0.28 + (bass[(r + pcs[1]) % 12] / bassPeak) * 0.08 + (bass[(r + pcs[2]) % 12] / bassPeak) * 0.08;
          const sevPenalty = pcs.length === 4 ? (sum[(r + pcs[3]) % 12] / peakC < 0.24 ? 0.18 : 0.04) : 0;
          const sc = (inE - outE * 0.55) / totC + rootNorm * 0.25 + bassBoost - sevPenalty;
          if (sc > bestSc) {
            bestSc = sc;
            sym = `${PC_NAMES[r]}${qual}`;
          }
        }
      }
    }
    rawChords.push({
      timeSec: +((p.opts.startSec ?? 0) + f * p.hHopSec).toFixed(2),
      endSec: +((p.opts.startSec ?? 0) + endF * p.hHopSec).toFixed(2),
      symbol: sym,
    });
  }
  const chords: { timeSec: number; endSec: number; symbol: string }[] = [];
  for (const rc of rawChords) {
    if (chords.length && chords[chords.length - 1].symbol === rc.symbol) chords[chords.length - 1].endSec = rc.endSec;
    else chords.push({ ...rc });
  }

  // Perceptual musician's-ear timbre & stereo verdicts.
  const timbreNotes: string[] = [];
  // A centered kick/sub stem is supposed to have little side or treble energy.
  const bassStem = detailBandsPct.bass + detailBandsPct.sub > 92 && centroidHz < 160;
  if (p.channels > 1 && p.stereo.phaseCorr < 0.05) {
    timbreNotes.push(`WARN: out-of-phase stereo cancellation (corr ${p.stereo.phaseCorr})`);
  } else if (p.channels > 1 && p.stereo.widthDb < -22 && !bassStem) {
    timbreNotes.push(`WARN: narrow/mono stereo image (S-M ${p.stereo.widthDb} dB)`);
  }
  if (p.channels > 1 && Math.abs(p.stereo.balanceDb) > 2.5) {
    timbreNotes.push(`WARN: lopsided stereo balance (${p.stereo.balanceDb > 0 ? 'R' : 'L'} heavier by ${Math.abs(p.stereo.balanceDb).toFixed(1)} dB)`);
  }
  const harshWarn = diagnoseEarHarshness(detailBandsPct.glare, detailBandsPct.core, centroidHz, p.psycho);
  if (harshWarn) timbreNotes.push(harshWarn);
  if ((detailBandsPct.highAir >= 0.45 && p.highFlatness >= 0.34) || detailBandsPct.highAir >= 3.2 || (p.peakAir7kPct >= 1.2 && p.peakHighFlatness >= 0.36)) {
    timbreNotes.push(`WARN: high-end fizz/hiss above 7 kHz (avg ${detailBandsPct.highAir}%, peak ${p.peakAir7kPct}%, flatness ${p.highFlatness}/${p.peakHighFlatness})`);
  }
  if (p.channels > 1 && p.stereo.phaseCorr >= 0.05 && p.stereo.phaseCorr < 0.16 && p.stereo.widthDb > -1.5) {
    timbreNotes.push(`WARN: over-wide/hollow stereo phase (S-M ${p.stereo.widthDb} dB, corr ${p.stereo.phaseCorr})`);
  }
  if (!bassStem && detailBandsPct.sparkle + detailBandsPct.highAir < 0.25 && centroidHz < 1100 && p.lufs > -55) {
    timbreNotes.push(`WARN: veiled/muffled highs (${(detailBandsPct.sparkle + detailBandsPct.highAir).toFixed(2)}% above 4.5 kHz, centroid ${centroidHz} Hz)`);
  }
  if (detailBandsPct.body >= 48 && centroidHz < 950) {
    timbreNotes.push(`WARN: boxy/muddy low-mids (${detailBandsPct.body}% in 250-600 Hz)`);
  }
  if (p.dur >= 10 && p.rangeDb < 2.8 && p.lufs > -50) {
    timbreNotes.push(`WARN: flat dynamics (3s range ${p.rangeDb} dB)`);
  }
  if (!timbreNotes.length) {
    const widthDesc = p.channels > 1 ? (p.stereo.widthDb >= -8 ? 'wide stereo stage' : 'moderate stereo stage') : 'mono source';
    const brightDesc = detailBandsPct.sparkle + detailBandsPct.highAir >= 1.5 ? 'open airy highs' : 'warm rounded highs';
    timbreNotes.push(`clean balanced timbre (${brightDesc}, ${widthDesc}, range ${p.rangeDb} dB)`);
  }

  // Downsample spectrogram/chromagram columns to <= 120 for compact visual rendering.
  const maxCols = 120;
  const colStep = Math.max(1, Math.ceil(p.frameSpec.length / maxCols));
  const spectrogram: number[][] = [];
  const chromagram: number[][] = [];
  for (let i = 0; i < p.frameSpec.length; i += colStep) {
    spectrogram.push(p.frameSpec[i]);
    const c = p.frameChroma[i];
    const m = Math.max(1e-6, ...c);
    chromagram.push(c.map((v) => +(v / m).toFixed(2)));
  }

  return {
    durationSec: p.dur,
    ...(p.opts.startSec !== undefined || p.opts.endSec !== undefined ? { sliced: [p.opts.startSec ?? 0, (p.opts.startSec ?? 0) + p.dur] } : {}),
    sampleRate: p.sr,
    channels: p.channels,
    lufs: p.lufs,
    peakDb: p.peakDb,
    rangeDb: p.rangeDb,
    crestDb: p.crestDb,
    sectionLufs: p.sectionLufs,
    clippedSamples: p.clipped,
    clicks: p.clicks,
    clickDetails: p.clickDetails,
    seamDb: p.seamDb,
    silences: p.silences,
    stereo: p.stereo,
    bandsPct,
    detailBandsPct,
    earGlareDb: p.psycho.earGlareDb,
    peakEarGlareDb: p.psycho.peakEarGlareDb,
    sharpnessAcum: p.psycho.sharpnessAcum,
    highFlatness: p.highFlatness,
    centroidHz,
    timbreNotes,
    bpm: bestBpm,
    bpmConfidence,
    onsetRate,
    key,
    altKey,
    ...(modulation ? { modulation } : {}),
    keyConfidence,
    chroma,
    chords,
    contour: p.contour,
    spectrogram,
    chromagram,
    envelopeDb: p.envelopeDb,
  };
}

export function formatAudioAnalysis(a: AudioAnalysis, label: string): string {
  const sliceTxt = a.sliced ? ` [slice ${a.sliced[0]}s..${a.sliced[1]}s]` : '';
  const topPcs = a.chroma
    .map((v, i) => ({ n: PC_NAMES[i], v }))
    .sort((x, y) => y.v - x.v)
    .slice(0, 6)
    .map((x) => `${x.n}:${x.v.toFixed(2)}`)
    .join(' ');
  const chordTxt = a.chords.slice(0, 12).map((c) => `${c.symbol}@${c.timeSec}s`).join(' -> ') + (a.chords.length > 12 ? ` (+${a.chords.length - 12} more)` : '');
  const contourPitches = a.contour.map((c) => c.midi);
  const contourTxt = contourPitches.length
    ? `range ${pitchName(Math.min(...contourPitches))}-${pitchName(Math.max(...contourPitches))}; sample ${a.contour.slice(0, 10).map((c) => `${pitchName(c.midi)}@${c.timeSec}s`).join(' ')}`
    : 'none detected (percussive or quiet)';
  const qa: string[] = [];
  if (a.clippedSamples > 0) qa.push(`${a.clippedSamples} clipped samples`);
  if (a.clicks > 0) {
    const locs = a.clickDetails.map((c) => `${c.timeSec}s (sample ${c.sample}, step ${c.step})`).join(', ');
    qa.push(`${a.clicks} click jump(s) at ${locs}`);
  }
  qa.push(`loop-wrap seam ${a.seamDb} dBFS${a.seamDb <= -36 ? ' (clean)' : ' (audible jump if looped)'}`);
  if (a.silences.length) qa.push(`silences: ${a.silences.slice(0, 4).map(([s, e]) => `${s}-${e}s`).join(', ')}`);
  const arcTxt = a.sectionLufs.length >= 3 ? ` | arc ${a.sectionLufs.map((v) => `${v}`).join(' -> ')} LUFS` : '';
  const d = a.detailBandsPct;

  return [
    `AUDIO ${label}${sliceTxt}: ${a.durationSec}s, ${a.sampleRate} Hz, ${a.channels} ch`,
    `LOUDNESS  ${a.lufs} LUFS, peak ${a.peakDb} dBFS, range ${a.rangeDb} dB, crest ${a.crestDb} dB${arcTxt}`,
    `STEREO    width(S-M) ${a.stereo.widthDb} dB, phase corr ${a.stereo.phaseCorr}, balance ${a.stereo.balanceDb >= 0 ? '+' : ''}${a.stereo.balanceDb} dB`,
    `SPECTRUM  centroid ${a.centroidHz} Hz, earGlare ${a.earGlareDb} dB (peak ${a.peakEarGlareDb} dB), sharpness ${a.sharpnessAcum} acum | sub ${d.sub}%  bass ${d.bass}%  body(250-600) ${d.body}%  core(600-2.2k) ${d.core}%  glare(2.2-4.5k) ${d.glare}%  sparkle(4.5-8k) ${d.sparkle}%  air(>8k) ${d.highAir}% (flatness ${a.highFlatness})`,
    `TIMBRE    ${a.timbreNotes.join('; ')}`,
    `RHYTHM    ~${a.bpm} bpm (conf ${a.bpmConfidence}), ${a.onsetRate} onsets/s`,
    `HARMONY   ${a.key} (conf ${a.keyConfidence}, alt ${a.altKey})${a.modulation ? ` | mod ${a.modulation}` : ''} | chroma ${topPcs}`,
    `CHORDS    ${chordTxt || 'N.C.'}`,
    `CONTOUR   ${contourTxt}`,
    `QA        ${qa.join('; ')}`,
  ].join('\n');
}

/** 3-panel acoustic contact sheet (Spectrogram + 12-pitch Chromagram + Loudness curve) for vision models. */
export function listenPage(a: AudioAnalysis, title: string): { html: string; width: number; height: number } {
  const W = 960, H = 430, L = 66, R = 20, PW = W - L - R;
  const cols = Math.max(1, a.spectrogram.length);
  const cw = PW / cols;
  const bins = a.spectrogram[0]?.length ?? 32;
  const specH = 150, specY = 34;
  const bh = specH / bins;
  const specRects: string[] = [];
  for (let x = 0; x < cols; x++) {
    const col = a.spectrogram[x];
    for (let b = 0; b < col.length; b++) {
      const norm = Math.max(0, Math.min(1, (col[b] + 68) / 62));
      if (norm < 0.06) continue;
      const r = Math.round(20 + 225 * Math.pow(norm, 1.3));
      const g = Math.round(24 + 165 * Math.pow(norm, 1.8));
      const bl = Math.round(55 + 140 * Math.sin(norm * Math.PI));
      specRects.push(`<rect x="${(L + x * cw).toFixed(1)}" y="${(specY + (bins - 1 - b) * bh).toFixed(1)}" width="${(cw + 0.6).toFixed(1)}" height="${(bh + 0.5).toFixed(1)}" fill="rgb(${r},${g},${bl})"/>`);
    }
  }
  const chrY = 206, chrH = 120, chRow = chrH / 12;
  const chrRects: string[] = [];
  for (let x = 0; x < a.chromagram.length; x++) {
    const col = a.chromagram[x];
    for (let pc = 0; pc < 12; pc++) {
      const v = col[pc];
      if (v < 0.12) continue;
      chrRects.push(`<rect x="${(L + x * cw).toFixed(1)}" y="${(chrY + (11 - pc) * chRow).toFixed(1)}" width="${(cw + 0.6).toFixed(1)}" height="${(chRow - 0.5).toFixed(1)}" fill="#38bdf8" fill-opacity="${(v * 0.9).toFixed(2)}"/>`);
    }
  }
  const pcLabels = PC_NAMES.map((n, pc) => `<text x="${L - 6}" y="${(chrY + (11 - pc + 0.78) * chRow).toFixed(1)}" text-anchor="end" fill="#9ca3af" font-size="8.5">${n}</text>`).join('');
  const envY = 348, envH = 56;
  const envPts = a.envelopeDb.map((d, i) => {
    const x = L + (i / Math.max(1, a.envelopeDb.length - 1)) * PW;
    const y = envY + envH * (1 - Math.max(0, Math.min(1, (d + 55) / 55)));
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const html = `<!doctype html><html><body style="margin:0;background:#111318;font:11px system-ui,sans-serif;color:#d1d5db"><svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
  <text x="${L}" y="20" fill="#f3f4f6" font-size="12" font-weight="600">${esc(title)} — ${a.durationSec}s · ${a.lufs} LUFS · ~${a.bpm} bpm · ${esc(a.key)}</text>
  <rect x="${L}" y="${specY}" width="${PW}" height="${specH}" fill="#171923"/>${specRects.join('')}
  <text x="${L - 6}" y="${specY + 10}" text-anchor="end" fill="#9ca3af" font-size="9">5.5k</text>
  <text x="${L - 6}" y="${specY + specH / 2}" text-anchor="end" fill="#9ca3af" font-size="9">550</text>
  <text x="${L - 6}" y="${specY + specH - 2}" text-anchor="end" fill="#9ca3af" font-size="9">55Hz</text>
  <rect x="${L}" y="${chrY}" width="${PW}" height="${chrH}" fill="#171923"/>${chrRects.join('')}${pcLabels}
  <rect x="${L}" y="${envY}" width="${PW}" height="${envH}" fill="#171923"/>
  ${envPts ? `<polyline fill="none" stroke="#a3e635" stroke-width="1.5" points="${envPts}"/>` : ''}
  <text x="${L - 6}" y="${envY + 10}" text-anchor="end" fill="#9ca3af" font-size="9">0dB</text>
  <text x="${L - 6}" y="${envY + envH - 2}" text-anchor="end" fill="#9ca3af" font-size="9">-55</text>
  </svg></body></html>`;
  return { html, width: W, height: H };
}
