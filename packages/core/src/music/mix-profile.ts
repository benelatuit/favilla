export const SUSTAINED_INSTRUMENTS = new Set(['strings', 'violin', 'viola', 'cello', 'flute', 'oboe', 'clarinet', 'horn', 'bassoon', 'ocarina', 'choir', 'modeled violin', 'modeled cello', 'supersaw', 'analog pad', 'synth brass', 'lead guitar', 'reese bass', 'sub bass']);
export const PEDALED_ARP_INSTRUMENTS = new Set(['piano', 'harp', 'vibraphone', 'kalimba', 'glockenspiel', 'celesta', 'harpsichord', 'marimba']);
export const UNPITCHED_INSTRUMENTS = new Set(['timpani', 'cymbal', 'bass drum', 'frame drum', 'tambourine', 'shaker', 'kick', 'snare', 'hihat', 'clap', 'taiko', 'braam', 'riser']);
export const BOWED_INSTRUMENTS = new Set(['violin', 'viola', 'strings', 'spiccato', 'cello']);

/** How each part sits in the mix against the tune: level (dB), a dip where the ear follows a tune, darkening, room. */
export const SEAT: Record<string, { level: number; carve: number; lowpass?: number; send: number; pan: number; duck?: number }> = {
  tune: { level: 0, carve: 0, send: 0.36, pan: 0 },
  // An answer speaks between the tune's notes: crisp, clear, and naturally audible without chasing +8 dB overrides.
  answer: { level: -10.5, carve: 1.5, send: 0.34, pan: 0.28 },
  counter: { level: -5.8, carve: 1.8, send: 0.32, pan: -0.26, duck: 2.4 },
  // A held pad wraps the stereo stage with silky 8.2 kHz air while breathing smoothly around the soloist.
  pad: { level: -14.5, carve: 3.2, lowpass: 8200, send: 0.44, pan: 0, duck: 2.2 },
  arp: { level: -8.2, carve: 2.4, send: 0.30, pan: -0.24, duck: 1.4 },
  ostinato: { level: -7.8, carve: 2.4, send: 0.24, pan: 0.22, duck: 1.4 },
  dance: { level: -7.8, carve: 2.4, lowpass: 9200, send: 0.26, pan: -0.20, duck: 1.4 },
  strike: { level: -7.8, carve: 2.4, lowpass: 9200, send: 0.28, pan: -0.18, duck: 1.4 },
  bass: { level: -4.4, carve: 0, lowpass: 3800, send: 0.14, pan: 0, duck: 0.6 },
  line: { level: -5.8, carve: 2, send: 0.28, pan: 0.18, duck: 1.6 },
  hits: { level: -3, carve: 0, send: 0.34, pan: 0 },
  pattern: { level: -6, carve: 0.6, send: 0.12, pan: 0 },
  kick: { level: -3, carve: 0, send: 0.035, pan: 0 },
  snare: { level: -6, carve: 0.8, send: 0.19, pan: 0.04 },
  hihat: { level: -12, carve: 0.6, send: 0.06, pan: -0.22 },
};

/** The level (dBFS, loudest 300 ms RMS of the loudest layer) every instrument is brought to before the mix. */
export const REFERENCE_DB = -18;
export const SOLOIST_INSTRUMENTS = new Set(['violin', 'cello', 'flute', 'oboe', 'clarinet', 'horn', 'bassoon', 'ocarina']);
export const ENSEMBLE_INSTRUMENTS = new Set(['strings', 'choir']);
export const RECORDED_VIB_INSTRUMENTS = new Set(['violin', 'cello', 'flute', 'oboe', 'bassoon', 'ocarina', 'strings', 'choir']);
export const KEYBOARD_SPREAD_INSTRUMENTS = new Set(['piano', 'harpsichord', 'harp', 'vibraphone', 'marimba', 'kalimba', 'glockenspiel', 'celesta']);
/** Broadband high-frequency unpitched percussion reads ~15 dB louder than pitched harmonics at equal RMS and smears if reverberated. */
export const NOISE_PERC_TRIM: Record<string, number> = { shaker: -12, tambourine: -8 };
export const NOISE_PERC_SEND: Record<string, number> = { shaker: 0.03, tambourine: 0.08 };

/** Acoustic body formants, surgical close-mic glare notches, and silky ribbon-mic air shelves calibrated to each instrument's measured spectrum. */
export type EqBand = { type: 'peaking' | 'lowpass' | 'highpass' | 'highshelf'; freq: number; gain?: number; q?: number };
export const INSTRUMENT_EQ: Record<string, EqBand[]> = {
  'electric guitar': [{ type: 'peaking', freq: 330, gain: -1.2, q: 0.8 }],
  'lead guitar': [{ type: 'peaking', freq: 780, gain: 2, q: 0.85 }],
  'electric bass': [{ type: 'peaking', freq: 830, gain: 1.6, q: 0.8 }],
  'analog pad': [{ type: 'highpass', freq: 85, q: 0.7 }],
  'modeled violin': [{ type: 'peaking', freq: 3050, gain: -2.4, q: 0.8 }],
  'crystal bell': [{ type: 'highshelf', freq: 5500, gain: -2 }],
  snare: [{ type: 'highpass', freq: 76, q: 0.7 }],
  violin: [
    { type: 'peaking', freq: 290, gain: 1.8, q: 0.8 },
    { type: 'peaking', freq: 1450, gain: 1.3, q: 0.9 },
    { type: 'peaking', freq: 2550, gain: -2.2, q: 0.9 },
    { type: 'peaking', freq: 3400, gain: -3.2, q: 0.9 },
    { type: 'lowpass', freq: 9800, q: 0.54 },
  ],
  spiccato: [
    { type: 'peaking', freq: 270, gain: 1.8, q: 0.85 },
    { type: 'peaking', freq: 3250, gain: -2.2, q: 1.05 },
    { type: 'lowpass', freq: 12600, q: 0.56 },
  ],
  cello: [
    { type: 'peaking', freq: 195, gain: 2.0, q: 0.8 },
    { type: 'peaking', freq: 1120, gain: 1.3, q: 0.95 },
    { type: 'peaking', freq: 3150, gain: -2.2, q: 1.15 },
    { type: 'lowpass', freq: 11800, q: 0.56 },
  ],
  strings: [
    { type: 'peaking', freq: 265, gain: 1.6, q: 0.8 },
    { type: 'peaking', freq: 3150, gain: -2.4, q: 1.05 },
    { type: 'lowpass', freq: 12800, q: 0.56 },
  ],
  flute: [
    { type: 'peaking', freq: 360, gain: 2.0, q: 0.85 },
    { type: 'peaking', freq: 2850, gain: -2.2, q: 1.4 },
    { type: 'highshelf', freq: 8600, gain: 1.6 },
  ],
  oboe: [
    { type: 'peaking', freq: 420, gain: 2.2, q: 0.85 },
    { type: 'peaking', freq: 2700, gain: -2.6, q: 1.25 },
    { type: 'lowpass', freq: 10400, q: 0.58 },
  ],
  clarinet: [
    { type: 'peaking', freq: 320, gain: 2.0, q: 0.85 },
    { type: 'peaking', freq: 2750, gain: -2.2, q: 1.25 },
    { type: 'lowpass', freq: 10800, q: 0.58 },
  ],
  piano: [
    { type: 'peaking', freq: 220, gain: 1.6, q: 0.8 },
    { type: 'peaking', freq: 3100, gain: -1.6, q: 1.4 },
    { type: 'highshelf', freq: 9600, gain: 1.8 },
  ],
  harp: [
    { type: 'peaking', freq: 250, gain: 1.6, q: 0.8 },
    { type: 'peaking', freq: 3200, gain: -1.4, q: 1.4 },
    { type: 'highshelf', freq: 7800, gain: 2.8 },
  ],
  glockenspiel: [
    { type: 'peaking', freq: 3400, gain: -3.2, q: 1.3 },
    { type: 'highshelf', freq: 9500, gain: 1.2 },
  ],
  vibraphone: [
    { type: 'peaking', freq: 3100, gain: -2.0, q: 1.3 },
    { type: 'highshelf', freq: 8800, gain: 1.8 },
  ],
  celesta: [
    { type: 'peaking', freq: 4800, gain: 2.0, q: 1.0 },
    { type: 'highshelf', freq: 8800, gain: 3.0 },
  ],
  bassoon: [
    { type: 'peaking', freq: 270, gain: 2.2, q: 0.85 },
    { type: 'peaking', freq: 2550, gain: -2.2, q: 1.4 },
    { type: 'highshelf', freq: 7200, gain: 1.8 },
  ],
  ocarina: [
    { type: 'peaking', freq: 380, gain: 1.8, q: 0.85 },
    { type: 'peaking', freq: 2850, gain: -2.4, q: 1.4 },
    { type: 'highshelf', freq: 7800, gain: 1.6 },
  ],
  horn: [
    { type: 'peaking', freq: 215, gain: 2.0, q: 0.82 },
    { type: 'peaking', freq: 940, gain: 1.8, q: 0.95 },
    { type: 'peaking', freq: 2950, gain: -2.0, q: 1.1 },
    { type: 'lowpass', freq: 11200, q: 0.58 },
  ],
  choir: [
    { type: 'peaking', freq: 310, gain: 2.4, q: 0.78 },
    { type: 'peaking', freq: 780, gain: 1.6, q: 0.88 },
    { type: 'peaking', freq: 2850, gain: -2.4, q: 1.05 },
    { type: 'lowpass', freq: 10600, q: 0.58 },
  ],
  shaker: [
    { type: 'highpass', freq: 1850, q: 0.7 },
    { type: 'peaking', freq: 4800, gain: -4.5, q: 0.95 },
    { type: 'lowpass', freq: 7600, q: 0.6 },
  ],
  tambourine: [
    { type: 'highpass', freq: 1400, q: 0.7 },
    { type: 'peaking', freq: 4200, gain: -3.5, q: 1.0 },
    { type: 'lowpass', freq: 8600, q: 0.55 },
  ],
  bass: [
    { type: 'peaking', freq: 92, gain: 2.2, q: 0.8 },
    { type: 'peaking', freq: 285, gain: -2.0, q: 1.0 },
    { type: 'peaking', freq: 1550, gain: 1.5, q: 1.0 },
  ],
  pizzicato: [
    { type: 'peaking', freq: 115, gain: 1.8, q: 0.85 },
    { type: 'peaking', freq: 310, gain: -1.6, q: 1.0 },
    { type: 'peaking', freq: 1850, gain: 1.4, q: 1.0 },
  ],
  'bass drum': [
    { type: 'peaking', freq: 68, gain: 2.8, q: 0.78 },
    { type: 'peaking', freq: 310, gain: -2.5, q: 1.0 },
    { type: 'peaking', freq: 2350, gain: 1.8, q: 1.1 },
  ],
  timpani: [
    { type: 'peaking', freq: 84, gain: 2.2, q: 0.8 },
    { type: 'peaking', freq: 330, gain: -2.0, q: 1.0 },
    { type: 'peaking', freq: 2050, gain: 1.6, q: 1.1 },
  ],
  'frame drum': [
    { type: 'peaking', freq: 138, gain: 2.2, q: 0.82 },
    { type: 'peaking', freq: 360, gain: -1.8, q: 1.0 },
    { type: 'peaking', freq: 2200, gain: 2.0, q: 1.05 },
  ],
  harpsichord: [
    { type: 'peaking', freq: 240, gain: 1.8, q: 0.85 },
    { type: 'peaking', freq: 3250, gain: -2.2, q: 1.2 },
  ],
  marimba: [
    { type: 'peaking', freq: 190, gain: 1.8, q: 0.85 },
    { type: 'peaking', freq: 2100, gain: 1.4, q: 1.0 },
  ],
};

/** Keep the scheduled release on the beat even when a slow attack starts early. */
export function attackAdvance(t: number, lead: number, sliced: boolean): number {
  return t > 0.005 && (!sliced || t > 0.03) ? Math.min(t, lead) : 0;
}
