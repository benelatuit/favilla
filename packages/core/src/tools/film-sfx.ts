import fs from 'node:fs';
import {parse} from 'yaml';
import {resolvePath} from '../util/paths';

const durationByType = {
  whoosh: .48,
  impact: .42,
  'sub-drop': 1.2,
  riser: 1.4,
  click: .045,
  shimmer: 1.25,
  boom: 1.1,
  footstep: .19
};
export type SfxType = keyof typeof durationByType;
export interface SfxCue {
  at: number;
  type: SfxType;
  gain?: number;
  pitch?: number;
  duration?: number;
  pan?: number
}
export function readCues(input: unknown, cwd: string): SfxCue[] {
  const cues = typeof input === 'string' ? parse(fs.readFileSync(resolvePath(cwd, input), 'utf8')) : input;
  if (cues == null) return [];
  if (!Array.isArray(cues)) throw new Error('sfx must be a cue array or its JSON/YAML file.');
  for (const [i, c] of cues.entries()) {
    if (!c || typeof c.type !== 'string' || !Object.hasOwn(durationByType, c.type) || !Number.isFinite(c.at) || c.at < 0 ||
        !['gain', 'pitch', 'duration', 'pan'].every(k => c[k] === undefined || Number.isFinite(c[k])) || c.duration <= 0 ||
        c.pitch <= 0 || c.gain < 0 || Math.abs(c.pan ?? 0) > 1)
      throw new Error(`Invalid sfx cue ${i + 1}.`);
  }
  return cues;
}

const rate = 48000, tau = 2 * Math.PI;
/** Stereo 16-bit PCM. Pitch is a frequency multiplier; cue times stay on the absolute film timeline. */
export function synthesizeSfx(cues: SfxCue[], seconds: number, from = 0): Buffer {
  const n = Math.ceil(seconds * rate), start = Math.round(from * rate);
  if (!Number.isSafeInteger(n) || n < 1 || n > rate * 1800) throw new Error('Render Foley in clips of up to 30 minutes.');
  const mix = new Float32Array(n * 2);
  for (const [index, cue] of cues.entries()) {
    const d = cue.duration ?? durationByType[cue.type], offset = Math.round(cue.at * rate) - start;
    const length = Math.round(d * rate), end = Math.min(length, n - offset);
    if (end <= Math.max(0, -offset)) continue;
    const pitch = cue.pitch ?? 1, pan = ((cue.pan ?? 0) + 1) * Math.PI / 4, gain = cue.gain ?? .72;
    const left = gain * Math.cos(pan), right = gain * Math.sin(pan);
    let seed = (index + 1) * 2654435761, low = 0, band = 0, phase = 0;
    for (let j = 0; j < end; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = seed / 2147483648 - 1, t = j / rate, p = j / length;
      low += Math.min(.95, (.025 + .24 * p) * pitch) * (noise - low);
      band += Math.min(.9, .018 * pitch) * (low - band);
      let sample: number;
      switch (cue.type) {
        case 'whoosh':
          sample = (low - band) * 4 * Math.sin(Math.PI * p) ** 2;
          break;
        case 'riser':
          phase += tau * pitch * (100 * 2 ** (4 * p)) / rate;
          sample = p ** 1.5 * (.55 * Math.sin(phase) + 1.8 * low);
          break;
        case 'click':
          sample = (.65 * noise + .35 * Math.sin(tau * 1900 * pitch * t)) * Math.exp(-10 * p);
          break;
        case 'shimmer':
          sample = [1, 1.25, 1.5, 2].reduce(
                       (s, h) =>
                           s + .25 * Math.sin(tau * 660 * h * pitch * t + 1.4 * Math.sin(tau * 1319 * t) * Math.exp(-6 * p)),
                       0) *
              Math.exp(-3 * p);
          break;
        default: {
          const sub = cue.type === 'sub-drop', foot = cue.type === 'footstep', boom = cue.type === 'boom';
          phase += tau * pitch * ((foot ? 82 : boom ? 36 : 45) + (sub ? 140 : 105) * Math.exp(-(sub ? 4 : 18) * p)) / rate;
          sample = Math.sin(phase) * Math.exp(-(sub ? 2.8 : 5) * p) +
              (foot ? 2.6 * low : .6 * noise) * Math.exp(-(foot ? 5 : 48) * p);
        }
      }
      if (j + offset < 0) continue;
      sample *= Math.min(1, j / 64, (length - 1 - j) / 160);
      const k = 2 * (j + offset);
      mix[k] += sample * left;
      mix[k + 1] += sample * right;
    }
  }
  const wav = Buffer.alloc(44 + 4 * n);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < mix.length; i++) wav.writeInt16LE(Math.round(32000 * Math.tanh(mix[i])), 44 + i * 2);
  return wav;
}

/** FFmpeg inputs follow the silent video. Pad the key so a short voice never truncates the bed. */
export function filmAudio(
    sound: string|undefined, voice: string|undefined, foley: string|undefined, from: number, seconds: number) {
  const inputs: string[] = [], filters: string[] = [], tracks: string[] = [];
  for (const [label, file] of [['bgm', sound], ['voice', voice], ['sfx', foley]] as const) {
    if (!file) continue;
    inputs.push(...(label === 'sfx' ? [] : ['-ss', String(from)]), '-i', file);
    filters.push(
        `[${tracks.length + 1}:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${seconds}[${label}]`);
    tracks.push(label);
  }
  if (sound && voice) {
    filters.push(
        '[voice]asplit[spoken][key]', '[bgm][key]sidechaincompress=threshold=0.035:ratio=2:attack=20:release=280[bed]');
    tracks[0] = 'bed';
    tracks[1] = 'spoken';
  }
  if (tracks.length)
    filters.push(
        tracks.map(t => `[${t}]`).join('') +
        `amix=inputs=${tracks.length}:normalize=0,alimiter=limit=0.95:latency=1[audio]`);
  return {
    inputs,
    maps: tracks.length ?
        ['-filter_complex', filters.join(';'), '-map', '[audio]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000'] :
        []
  };
}
