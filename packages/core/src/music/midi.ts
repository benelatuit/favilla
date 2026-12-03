import fs from 'node:fs';
import { pitchName } from './theory';

const GM_FAMILIES = [
  'piano', 'chromatic percussion', 'organ', 'guitar', 'bass', 'strings', 'ensemble', 'brass',
  'reed', 'pipe', 'synth lead', 'synth pad', 'synth fx', 'ethnic', 'percussive', 'sfx',
];

export interface MidiTrackSummary {
  index: number;
  name: string;
  channel: number;
  program: string;
  notes: number;
  range: string;
  excerpt: string;
}

export interface MidiSummary {
  format: number;
  ppq: number;
  durationSec: number;
  bars: number;
  meter: string;
  bpm: number;
  key?: string;
  tracks: MidiTrackSummary[];
}

export function readMidiFile(filePath: string): MidiSummary {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 14 || buf.toString('ascii', 0, 4) !== 'MThd') {
    throw new Error('Not a Standard MIDI File (missing MThd header)');
  }
  const format = buf.readUInt16BE(8);
  const ntrks = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if (division & 0x8000) throw new Error('SMPTE timecode MIDI division is not supported');
  const ppq = division || 480;

  let pos = 8 + buf.readUInt32BE(4);
  const tempos: { tick: number; usPerBeat: number }[] = [];
  let meterNum = 4;
  let meterDen = 4;
  let keySig: string | undefined;
  let maxTick = 0;

  interface RawNote { tick: number; endTick: number; pitch: number; vel: number; ch: number }
  const rawTracks: { name: string; program: number; ch: number; notes: RawNote[] }[] = [];

  for (let t = 0; t < ntrks && pos + 8 <= buf.length; t++) {
    const id = buf.toString('ascii', pos, pos + 4);
    const len = buf.readUInt32BE(pos + 4);
    pos += 8;
    const end = Math.min(buf.length, pos + len);
    if (id !== 'MTrk') {
      pos = end;
      continue;
    }
    let p = pos;
    let tick = 0;
    let running = 0;
    let name = '';
    let program = 0;
    let mainCh = 0;
    const open = new Map<number, { tick: number; vel: number; ch: number }[]>();
    const notes: RawNote[] = [];

    const readVar = () => {
      let v = 0;
      for (let k = 0; k < 4 && p < end; k++) {
        const b = buf[p++];
        v = (v << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      return v;
    };

    while (p < end) {
      tick += readVar();
      if (tick > maxTick) maxTick = tick;
      if (p >= end) break;
      let status = buf[p];
      if (status < 0x80) status = running;
      else {
        p++;
        if (status < 0xf0) running = status;
      }
      if (status === 0xff) {
        const meta = buf[p++];
        const mlen = readVar();
        const mEnd = Math.min(end, p + mlen);
        if (meta === 0x03 && !name) name = buf.toString('utf8', p, mEnd).replace(/[^\x20-\x7e]+/g, '').trim();
        else if (meta === 0x51 && mlen === 3) tempos.push({ tick, usPerBeat: (buf[p] << 16) | (buf[p + 1] << 8) | buf[p + 2] });
        else if (meta === 0x58 && mlen >= 2) {
          meterNum = buf[p];
          meterDen = 1 << buf[p + 1];
        } else if (meta === 0x59 && mlen >= 2 && !keySig) {
          const sf = buf.readInt8(p);
          const mi = buf[p + 1];
          const maj = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
          const min = ['Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#'];
          const root = (mi ? min : maj)[sf + 7];
          if (root) keySig = `${root} ${mi ? 'minor' : 'major'}`;
        }
        p = mEnd;
      } else if (status === 0xf0 || status === 0xf7) {
        p = Math.min(end, p + readVar());
      } else {
        const hi = status & 0xf0;
        const ch = status & 0x0f;
        const d1 = p < end ? buf[p++] : 0;
        const d2 = hi === 0xc0 || hi === 0xd0 ? 0 : p < end ? buf[p++] : 0;
        if (hi === 0xc0) {
          program = d1;
          mainCh = ch;
        } else if (hi === 0x90 && d2 > 0) {
          mainCh = ch;
          const k = (ch << 8) | d1;
          const arr = open.get(k) ?? [];
          arr.push({ tick, vel: d2, ch });
          open.set(k, arr);
        } else if (hi === 0x80 || (hi === 0x90 && d2 === 0)) {
          const k = (ch << 8) | d1;
          const arr = open.get(k);
          const st = arr?.shift();
          if (st && tick > st.tick) notes.push({ tick: st.tick, endTick: tick, pitch: d1, vel: st.vel, ch: st.ch });
        }
      }
    }
    rawTracks.push({ name, program, ch: mainCh, notes: notes.sort((a, b) => a.tick - b.tick || b.pitch - a.pitch) });
    pos = end;
  }

  tempos.sort((a, b) => a.tick - b.tick);
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, usPerBeat: 500_000 });
  const bpm = Math.round((60_000_000 / tempos[0].usPerBeat) * 10) / 10;
  const ticksPerBeat = ppq * (4 / meterDen);
  const beatsPerBar = meterNum;
  let sec = 0;
  for (let i = 0; i < tempos.length; i++) {
    const t0 = tempos[i].tick;
    const t1 = i + 1 < tempos.length ? Math.min(maxTick, tempos[i + 1].tick) : maxTick;
    if (t1 > t0) sec += ((t1 - t0) / ppq) * (tempos[i].usPerBeat / 1_000_000);
  }

  const tracks: MidiTrackSummary[] = rawTracks
    .map((tr, idx) => {
      if (!tr.notes.length) return null;
      const lo = Math.min(...tr.notes.map((n) => n.pitch));
      const hi = Math.max(...tr.notes.map((n) => n.pitch));
      const byBar = new Map<number, string[]>();
      for (const n of tr.notes.slice(0, 32)) {
        const bar = Math.floor(n.tick / (ticksPerBeat * beatsPerBar)) + 1;
        if (bar > 8) break;
        const dur = Math.max(0.25, Math.round(((n.endTick - n.tick) / ticksPerBeat) * 4) / 4);
        const list = byBar.get(bar) ?? [];
        if (list.length < 8) list.push(`${pitchName(n.pitch)}:${dur}`);
        byBar.set(bar, list);
      }
      const excerpt = [...byBar.entries()].slice(0, 4).map(([b, ns]) => `${b}: ${ns.join(' ')}`).join(' | ');
      return {
        index: idx + 1,
        name: tr.name || `Track ${idx + 1}`,
        channel: tr.ch + 1,
        program: tr.ch === 9 ? 'drums' : GM_FAMILIES[Math.floor(tr.program / 8)] ?? `prog ${tr.program}`,
        notes: tr.notes.length,
        range: tr.ch === 9 ? 'percussion' : `${pitchName(lo)}-${pitchName(hi)}`,
        excerpt,
      };
    })
    .filter((x): x is MidiTrackSummary => x !== null);

  return {
    format,
    ppq,
    durationSec: +sec.toFixed(2),
    bars: Math.max(1, Math.ceil(maxTick / (ticksPerBeat * beatsPerBar))),
    meter: `${meterNum}/${meterDen}`,
    bpm,
    ...(keySig ? { key: keySig } : {}),
    tracks,
  };
}

export function formatMidiSummary(m: MidiSummary, label: string): string {
  const head = `MIDI ${label}: ${m.durationSec}s, ${m.bars} bars, ${m.meter} at ${m.bpm} bpm${m.key ? `, key ${m.key}` : ''} (format ${m.format}, ${m.ppq} ppq, ${m.tracks.length} active tracks)`;
  const rows = m.tracks.map((t) => `  [${t.index}] ${t.name} (ch ${t.channel}, ${t.program}): ${t.notes} notes, range ${t.range}${t.excerpt ? ` — ${t.excerpt}` : ''}`);
  return [head, ...rows].join('\n');
}
