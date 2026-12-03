import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';

export interface AudioEnvelope {
  duration: number;
  fps: number;
  from: number;
  bpm: number;
  beatOffset: number;
  /** Per-frame RMS, quantized to 0..1000 independently for each band. */
  energy: number[];
  bass: number[];
  mid: number[];
  high: number[];
  /** Transient peaks in absolute soundtrack seconds. */
  onsets: { t: number; strength: number }[];
}

const cache = new Map<string, AudioEnvelope>();
const sr = 16_000;
const alphaLow = 1 - Math.exp(-2 * Math.PI * 180 / sr);
const alphaMid = 1 - Math.exp(-2 * Math.PI * 2200 / sr);

function quantize(rms: number[]): number[] {
  const sorted = [...rms].sort((a, b) => a - b);
  const ref = Math.max(1, sorted[Math.floor((sorted.length - 1) * 0.98)] || sorted[sorted.length - 1]);
  return rms.map(x => Math.min(1000, Math.round(1000 * x / ref)));
}

function rhythm(bass: number[], mid: number[], high: number[], fps: number, from: number) {
  const rise = (a: number[], i: number) => Math.max(0, a[i] - (a[i - 1] ?? 0));
  const flux = bass.map((_, i) => 1.3 * rise(bass, i) + rise(mid, i) + 0.8 * rise(high, i));
  const peak = flux.reduce((a, b) => Math.max(a, b), 0);
  const radius = Math.ceil(fps * 0.25);
  const hits: number[] = [];
  for (let i = 0; i < flux.length; i++) {
    const v = flux[i];
    if (!v || v < (flux[i - 1] ?? 0) || v <= (flux[i + 1] ?? 0)) continue;
    const near = flux.slice(Math.max(0, i - radius), i + radius + 1);
    if (v <= Math.max(8, near.reduce((a, b) => a + b, 0) / near.length * 1.3)) continue;
    const last = hits.at(-1);
    if (last === undefined || (i - last) / fps >= 0.12) hits.push(i);
    else if (v > flux[last]) hits[hits.length - 1] = i;
  }
  const onsets = hits.map(i => ({ t: +(from + i / fps).toFixed(3), strength: +(flux[i] / peak).toFixed(3) }));
  let bpm = 120, best = 0;
  for (let lag = Math.max(1, Math.round(fps * 60 / 185)); lag <= Math.round(fps * 60 / 72) && lag < flux.length; lag++) {
    let score = 0;
    for (let i = lag; i < flux.length; i++) score += flux[i] * flux[i - lag];
    if (score > best) {
      best = score;
      bpm = fps * 60 / lag;
      if (bpm > 185) bpm /= 2;
      if (bpm < 72) bpm *= 2;
    }
  }
  bpm = +bpm.toFixed(1);
  const period = 60 / bpm;
  const bins = Array<number>(Math.max(1, Math.round(fps * period))).fill(0);
  for (const i of hits) bins[Math.round((from + i / fps) / period * bins.length) % bins.length] += flux[i] * (1 + bass[i] / 1000);
  const beatOffset = bins.indexOf(Math.max(...bins)) * period / bins.length;
  return { bpm, beatOffset, onsets };
}

export async function extractAudioEnvelope(soundPath: string, opts: { fps?: number; from?: number; to?: number } = {}): Promise<AudioEnvelope | null> {
  const fps = Math.max(6, Math.min(60, Number.isFinite(opts.fps) ? opts.fps! : 24));
  const from = Math.max(0, opts.from ?? 0), to = opts.to;
  if (!Number.isFinite(from) || (to !== undefined && (!Number.isFinite(to) || to <= from))) return null;
  const file = await realpath(soundPath).catch(() => null);
  if (!file) return null;
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) return null;
  const key = `${file}|${st.mtimeMs}|${st.size}|${fps}|${from}|${to}`;
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }

  const args = ['-v', 'error', ...(from ? ['-ss', String(from)] : []), '-i', file, ...(to === undefined ? [] : ['-t', String(to - from)]), '-vn', '-ac', '1', '-ar', String(sr), '-f', 's16le', '-'];
  const child = spawn('ffmpeg', args, { windowsHide: true, timeout: 25_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  const bands: number[][] = [[], [], [], []];
  const sums = [0, 0, 0, 0];
  let samples = 0, count = 0, low = 0, lp2200 = 0, spare: Buffer | undefined;
  const flush = () => {
    for (let j = 0; j < bands.length; j++) { bands[j].push(Math.sqrt(sums[j] / count)); sums[j] = 0; }
    count = 0;
  };
  // Keep only frame sums while decoding; pipe chunks need not end on a sample or frame boundary.
  child.stdout.on('data', (buf: Buffer) => {
    if (spare) buf = Buffer.concat([spare, buf]);
    spare = buf.length % 2 ? buf.subarray(-1) : undefined;
    if (buf.byteOffset % 2) buf = Buffer.from(buf);
    const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
    for (const x of pcm) {
      low += alphaLow * (x - low);
      lp2200 += alphaMid * (x - lp2200);
      sums[0] += x * x; sums[1] += low * low; sums[2] += (lp2200 - low) ** 2; sums[3] += (x - lp2200) ** 2;
      samples++; count++;
      if (samples >= (bands[0].length + 1) * sr / fps) flush();
    }
  });
  const ok = await new Promise<boolean>(resolve => { child.once('error', () => resolve(false)); child.once('close', code => resolve(code === 0)); });
  if (!ok || !samples) return null;
  if (count) flush();
  const [energy, bass, mid, high] = bands.map(quantize);
  const envelope = { duration: samples / sr, fps, from, energy, bass, mid, high, ...rhythm(bass, mid, high, fps, from) };
  cache.set(key, envelope);
  if (cache.size > 16) cache.delete(cache.keys().next().value!);
  return envelope;
}
