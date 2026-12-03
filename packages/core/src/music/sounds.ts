import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { envProxy, http } from '../net/http';
import { appPath, assetsDir } from '../util/paths';

/**
 * Real recorded instruments, CC0 or public domain, fetched the first time a piece needs them into Favilla's cache (never
 * into a project) and checked against their git blob hashes: a sustained string section, a grand piano, harp, mallets,
 * plucked bass, drums with skins and a cymbal that swells. Only the zones a piece plays are fetched. WAV files are kept
 * as Opus when ffmpeg is there, a tenth of the size.
 */

export interface Zone {
  file: string;
  key: number | null;
  lo?: number;
  hi?: number;
  vel: [number, number];
  sha: string;
  size: number;
  /** Measured loudest 250 ms RMS of this zone in dBFS, for seamless cross-pitch and cross-layer calibration. */
  level?: number;
  /** Pre-onset dead silence in seconds trimmed on playback so every zone speaks right on the beat. */
  lead?: number;
  /** Timestamp in seconds where a sustained zone reaches steady singing tone, avoiding slow-swell dropouts on fast/legato notes. */
  steady?: number;
  /** Fine pitch calibration offset in cents measured against A4=440 Hz. */
  tune?: number;
  /** A cymbal swell's length in seconds. */
  swell?: number;
}

export interface Instrument {
  source: string;
  family: string;
  kind: 'struck' | 'plucked' | 'sustained' | 'hit';
  range?: [number, number];
  release?: number;
  attack?: number;
  /** Its recorded level: the loudest 300 ms RMS of its loudest layer near mid-range, in dBFS (measured when the catalogue was built). */
  level?: number;
  zones: Zone[];
}

export interface Catalogue {
  sources: Record<string, { base: string; license: string; credit: string }>;
  palettes: Record<string, string[]>;
  instruments: Record<string, Instrument>;
}

const virtual: [string, Instrument['kind'], number, number, ...string[]][] = [
  ['acoustic guitar', 'plucked', 40, 88, 'steel guitar'],
  ['nylon guitar', 'plucked', 40, 86, 'classical guitar'],
  ['koto', 'plucked', 45, 91, 'guzheng'],
  ['epiano', 'struck', 36, 96, 'rhodes', 'electric piano'],
  ['crystal bell', 'struck', 55, 103, 'glass bell'],
  ['modeled violin', 'sustained', 55, 96, 'synth violin', 'violin synth'],
  ['modeled cello', 'sustained', 36, 79, 'synth cello'],
  ['electric guitar', 'plucked', 34, 88, 'clean guitar', 'crunch guitar', 'rhythm guitar'],
  ['lead guitar', 'sustained', 38, 93, 'overdrive guitar', 'distorted guitar'],
  ['electric bass', 'plucked', 28, 67, 'rock bass', 'pick bass'],
  ['supersaw', 'sustained', 36, 96, 'synth lead'],
  ['analog pad', 'sustained', 36, 91, 'warm pad', 'synth pad'],
  ['synth pluck', 'plucked', 36, 96, 'pluck', 'arp synth'],
  ['synth brass', 'sustained', 36, 88],
  ['sub bass', 'sustained', 24, 55, '808', 'sub'],
  ['reese bass', 'sustained', 24, 60, 'reese', 'synth bass'],
  ['kick', 'hit', 24, 60, 'kick drum'], ['snare', 'hit', 36, 84, 'snare drum'],
  ['hihat', 'hit', 42, 90, 'hat', 'hi hat', 'closed hat', 'open hat'],
  ['clap', 'hit', 36, 84], ['taiko', 'hit', 24, 64, 'war drum'],
  ['braam', 'hit', 24, 72, 'impact', 'trailer hit'], ['riser', 'hit', 24, 96, 'sweep'],
];
export const synthNames = Object.fromEntries(virtual.flatMap(([name, , , , ...aliases]) =>
  [name, ...aliases].map(alias => [alias, name])));
export const normalizedName = (name: string) => name.trim().toLowerCase().replace(/[-\s]+/g, ' ');
export const instrumentName = (name: string) => {
  const key = normalizedName(name);
  return Object.hasOwn(synthNames, key) ? synthNames[key] : key;
};

let cached: Catalogue | null = null;
export function catalogue(): Catalogue {
  if (cached) return cached;
  cached = JSON.parse(fs.readFileSync(path.join(assetsDir(), 'music', 'sounds.json'), 'utf8')) as Catalogue;
  const strings = cached.instruments.strings;
  cached.instruments.viola ??= { ...strings, range: [48, 86], zones: strings.zones.filter(z => /ViolaEns/i.test(z.file)) };
  for (const [name, kind, lo, hi, ...aliases] of virtual) {
    const ins: Instrument = { source: 'favilla-synth-v33', family: 'modeled', kind, range: [lo, hi], zones: [] };
    cached.instruments[name] = ins;
    // Lookups accept score spellings; enumeration lists each instrument only once.
    for (const alias of new Set([name, ...aliases].flatMap(a => [a, a.replaceAll(' ', '-')]))) {
      if (alias !== name) Object.defineProperty(cached.instruments, alias, { value: ins });
    }
  }
  const drums = ['kick', 'snare', 'hihat', 'clap', 'riser'];
  Object.assign(cached.palettes, {
    hybrid: ['strings', 'horn', 'piano', 'analog pad', 'taiko', 'braam', ...drums],
    rock: ['electric guitar', 'lead guitar', 'electric bass', 'epiano', ...drums],
    electronic: ['supersaw', 'sub bass', 'synth pluck', 'reese bass', 'analog pad', ...drums],
    lofi: ['nylon guitar', 'epiano', 'electric bass', 'analog pad', ...drums],
  });
  return cached;
}

export interface Pick {
  zone: Zone;
  /** Playback rate: 2 to the power of the semitones from the sample to the note, over 12. */
  rate: number;
  gainDb: number;
  /** Velocity-independent zone calibration trim in dB (used by the runtime homogenizer). */
  zoneTrimDb?: number;
  /** Sample buffer start offset in seconds, trimming leading silence. */
  offset: number;
  leadCompSec?: number;
  /** Subtle micro-detune in cents for neighbor-zone round-robin organic warmth. */
  detuneCents?: number;
  /** Optional secondary velocity-layer blend for seamless p-to-f timbre crossfading. */
  blend?: { zone: Zone; rate: number; gainDb: number; zoneTrimDb?: number; offset: number; detuneCents?: number; cc1?: boolean };
}

interface PickOptions { dur?: number; legato?: boolean; rebow?: boolean; rr?: number; dynamicPhrase?: boolean; ensemble?: boolean }

/** The sample for a note: coherent high-SNR soloist cores, continuous ensemble CC1, and smooth monotonic calibration. */
export function pickZone(
  ins: Instrument,
  key: number | null,
  vel: number,
  swell?: number,
  opts?: PickOptions,
): Pick {
  if (swell !== undefined) {
    const swells = ins.zones.filter((z) => z.swell !== undefined).sort((a, b) => a.swell! - b.swell!);
    const fit = [...swells].reverse().find((z) => z.swell! <= swell + 0.01) ?? swells[0];
    if (fit) return { zone: fit, rate: 1, gainDb: 0, zoneTrimDb: 0, offset: 0 };
  }
  const plain = ins.zones.filter((z) => z.swell === undefined);
  const baseLvl = ins.level ?? -18;
  const isEnsembleSustained = ins.kind === 'sustained' && (opts?.ensemble || plain.some((z) => /Ens_/i.test(z.file) || /choir/i.test(z.file)));
  // Soloist sustained voices lock onto one consistent high-SNR recording core when arranged/rendered (opts provided) so adjacent notes never flip vibrato takes or blast -55 dBFS soft takes +28 dB; bare pickZone(ins, key, vel) keeps raw velocity-layer lookup intact.
  const highLayerPool = plain.filter((z) => z.vel[1] >= 100 && z.key !== null);
  const soloCore = Boolean(opts) && ins.kind === 'sustained' && !isEnsembleSustained && highLayerPool.length >= 4;
  // Special case: flute v1 is warm vibrato while v2/v3 are dry non-vibrato; keep flute on its cohesive vibrato v1 core so notes never jump from vibrato to dry!
  const isFluteVib = soloCore && plain.some((z) => /Flute_susvib/i.test(z.file)) && plain.some((z) => /Flute_susNV/i.test(z.file));
  const fluteCore = isFluteVib ? plain.filter((z) => /Flute_susvib/i.test(z.file)) : [];
  // Curate solo violin core: skip k=72 (muffled wolf-note), k=55 (sul-ponticello +28 dB H3 buzz), and k=79 (sawtooth 0 dB/oct steel glare) so fleshy sul-A/vibrato neighbors (like A5_f k=81) cover every pitch within <= 4 semitones.
  const isViolinSolo = soloCore && plain.some((z) => /LLVln_ArcoVib/i.test(z.file));
  const violinCore = isViolinSolo ? highLayerPool.filter((z) => z.key !== 72 && z.key !== 55 && z.key !== 79) : [];
  const soloPool = fluteCore.length >= 4 ? fluteCore : violinCore.length >= 8 ? violinCore : highLayerPool;

  const layerVel = soloCore ? 96 : vel;
  const layer = soloCore ? soloPool : plain.filter((z) => layerVel >= z.vel[0] && layerVel <= z.vel[1]);
  const gap = (z: Zone) => Math.min(Math.abs(layerVel - z.vel[0]), Math.abs(layerVel - z.vel[1]));
  const zones = layer.length ? layer : plain.filter((z) => gap(z) === Math.min(...plain.map(gap)));
  // Smooth monotonic dynamic curve plus per-zone levelling and ISO-226 psychoacoustic equal-loudness taper in the 1.2-4.2 kHz ear-canal horn region.
  const velDb = Math.max(-13, Math.min(5.5, (vel - 76) * 0.155));
  const highTaper = key === null
    ? 0
    : isViolinSolo
      ? (key > 73 ? -Math.min(6.2, (key - 73) * 0.38) : 0)
      : opts && ins.kind === 'sustained'
        ? (key > 73 ? -Math.min(5.6, (key - 73) * 0.33) : 0)
        : (key > 78 ? -Math.min(4.2, (key - 78) * 0.28) : 0);
  // Cap extreme positive noise-floor boosts on severely under-recorded soft zones while keeping spiccato/piano calibration exact.
  const maxBoost = ins.kind === 'sustained' ? 20 : 24;
  const finish = (zone: Zone, rate: number, extraDb = 0, extraOffset = 0, detuneCents?: number): Pick => {
    const zoneTrim = zone.level !== undefined ? Math.max(-26, Math.min(maxBoost, baseLvl - zone.level)) : 0;
    const lead = zone.lead ?? 0;
    let offset = lead + extraOffset;
    if (ins.kind === 'sustained' && zone.steady !== undefined) {
      if (opts) {
        const swell = Math.max(0, zone.steady - lead);
        offset += opts.legato && !opts.rebow
          ? swell * 0.68
          : isViolinSolo
            ? Math.min(0.042, Math.max(0.018, swell * 0.45))
            : Math.min(0.028, swell * 0.18);
      } else if (zone.steady > lead + 0.15) offset = Math.max(lead, zone.steady - 0.11) + extraOffset;
    }
    const totalCents = (zone.tune ?? 0) + (detuneCents ?? 0);
    return {
      zone,
      rate,
      gainDb: velDb + zoneTrim + highTaper + extraDb,
      zoneTrimDb: zoneTrim,
      offset,
      ...(opts && ins.kind === 'sustained' && (!opts.legato || opts.rebow) ? { leadCompSec: Math.min(0.028, Math.max(0, (zone.steady ?? lead) - offset) * 0.32) } : {}),
      ...(totalCents !== 0 ? { detuneCents: +totalCents.toFixed(2) } : {}),
    };
  };
  if (key === null || zones[0].key === null) {
    const rrIdx = opts?.rr !== undefined ? opts.rr % zones.length : Math.min(zones.length - 1, Math.floor(((vel % 7) / 7) * zones.length));
    return finish(zones[rrIdx], 1, 0, opts?.rr ? (opts.rr % 3) * 0.0015 : 0, opts?.rr ? ((opts.rr % 3) - 1) * 8 : undefined);
  }
  const pickForLayer = (pool: Zone[], rrStep: number, sulAWarmth = false, targetKey: number = key) => {
    const holding = sulAWarmth ? [] : pool.filter((z) => z.lo !== undefined && z.hi !== undefined && targetKey >= z.lo && targetKey <= z.hi);
    const primary = holding[0] ?? pool.reduce((m, z) => {
      const dZ = targetKey - z.key!;
      const dM = targetKey - m.key!;
      // On solo violin, slightly favor pitching a higher zone down 1-4 semitones (sul-A warmth) over pitching a lower zone up into steel formant glare.
      const costZ = sulAWarmth ? (dZ >= 0 ? dZ * 1.45 : -dZ * 0.8) : Math.abs(dZ);
      const costM = sulAWarmth ? (dM >= 0 ? dM * 1.45 : -dM * 0.8) : Math.abs(dM);
      return costZ < costM ? z : m;
    }, pool[0]);
    const sameKey = pool.filter((z) => z.key === primary.key);
    if (sameKey.length >= 2 && !opts?.legato) {
      return { z: sameKey[rrStep % sameKey.length], extraOff: 0, cents: undefined as number | undefined };
    }
    // Keep sustained vibrato soloists locked to their native pitch zone so recorded vibrato speed never warps +-25% across adjacent notes.
    if (rrStep === 0 || opts?.legato || soloCore) return { z: primary, extraOff: 0, cents: undefined as number | undefined };
    // Neighbor-zone round-robin: borrow adjacent +-1..4 semitone zones with inverse pitch rate so repeated hits never machine-gun.
    const near = pool
      .filter((z) => z.key !== null && Math.abs(z.key - targetKey) <= 4)
      .sort((a, b) => {
        const da = Math.abs(a.key! - targetKey);
        const db = Math.abs(b.key! - targetKey);
        if (da !== db) return da - db;
        return rrStep === 1 ? b.key! - a.key! : a.key! - b.key!;
      });
    const chosen = near.length >= 2 ? near[Math.min(near.length - 1, rrStep)] : primary;
    return {
      z: chosen,
      extraOff: rrStep * 0.0025,
      cents: rrStep === 1 ? 1.8 : -1.8,
    };
  };
  const rrStep = opts?.rr !== undefined ? opts.rr % 3 : 0;
  const chosen = pickForLayer(zones, rrStep, isViolinSolo);
  // Stagger the two slurred violin entries by half the 16 ms desk offset.
  const deskAlignment = isViolinSolo && opts?.legato && !opts.rebow ? 0.008 : 0;
  const mainPick = finish(chosen.z, 2 ** ((key - chosen.z.key!) / 12), isViolinSolo ? -1.25 : 0, chosen.extraOff + deskAlignment, chosen.cents);

  // Concertmaster + Chamber Desk Silk Blend: below Eb5 fuse unison chamber desk (-6.2 dB); on high E-string (>= Eb5) anchor a warm -1 octave Viola/Violin wooden body cushion (-7.2 dB) so high violin sings round and three-dimensional instead of thin wire.
  if (isViolinSolo) {
    const strIns = catalogue().instruments.strings;
    const deskPool = strIns?.zones.filter((z) => z.swell === undefined && z.vel[1] >= 100 && z.key !== null && /VlnEns|ViolaEns/i.test(z.file)) ?? [];
    if (deskPool.length >= 4 && strIns?.source === ins.source) {
      const deskKey = key >= 75 ? key - 12 : key;
      const deskPick = pickForLayer(deskPool, 0, false, deskKey);
      const deskFinished = finish(deskPick.z, 2 ** ((deskKey - deskPick.z.key!) / 12), key >= 75 ? -11.2 : -6.6, 0.018, 1.5);
      mainPick.blend = {
        zone: deskFinished.zone,
        rate: deskFinished.rate,
        gainDb: deskFinished.gainDb,
        zoneTrimDb: deskFinished.zoneTrimDb,
        offset: deskFinished.offset,
        ...(deskFinished.detuneCents !== undefined ? { detuneCents: deskFinished.detuneCents } : {}),
      };
      return mainPick;
    }
  }

  // Continuous CC1 dual-layer morphing for ENSEMBLE sustained instruments across ALL durations (zero 0.36s hard switch!).
  const softPool = plain.filter((z) => z.vel[1] <= 80 && z.key !== null);
  const loudPool = plain.filter((z) => z.vel[0] >= 70 && z.key !== null);
  const hasEnsembleDual = isEnsembleSustained && softPool.length > 0 && loudPool.length > 0 && softPool[0] !== loudPool[0];
  if (hasEnsembleDual && opts?.dynamicPhrase) {
    const sPick = pickForLayer(softPool, 0);
    const lPick = pickForLayer(loudPool, 0);
    if (sPick.z.sha !== lPick.z.sha) {
      const primarySoft = finish(sPick.z, 2 ** ((key - sPick.z.key!) / 12), 0, chosen.extraOff, chosen.cents);
      const secondaryLoud = finish(lPick.z, 2 ** ((key - lPick.z.key!) / 12), 0, chosen.extraOff, chosen.cents);
      primarySoft.blend = {
        zone: secondaryLoud.zone,
        rate: secondaryLoud.rate,
        gainDb: secondaryLoud.gainDb,
        zoneTrimDb: secondaryLoud.zoneTrimDb,
        offset: secondaryLoud.offset,
        ...(secondaryLoud.detuneCents !== undefined ? { detuneCents: secondaryLoud.detuneCents } : {}),
        cc1: true,
      };
      return primarySoft;
    }
  }

  // Smooth +-7 velocity equal-power crossfade across layer boundaries on multi-layer struck/plucked instruments (piano, harp, marimba, bass).
  if (opts && ins.kind !== 'sustained' && chosen.z.vel) {
    const [vLo, vHi] = chosen.z.vel;
    const xHalf = 7;
    let adjPool: Zone[] | null = null;
    let alpha = 0;
    if (vHi < 127 && vel >= vHi - xHalf) {
      adjPool = plain.filter((z) => z.key !== null && z.vel[0] > vHi - 2 && z.vel[0] <= vHi + 4);
      alpha = (vel - (vHi - xHalf)) / (2 * xHalf);
    } else if (vLo > 1 && vel <= vLo + xHalf) {
      adjPool = plain.filter((z) => z.key !== null && z.vel[1] < vLo + 2 && z.vel[1] >= vLo - 4);
      alpha = ((vLo + xHalf) - vel) / (2 * xHalf);
    }
    if (adjPool && adjPool.length > 0 && alpha > 0.08 && alpha < 0.92) {
      const adj = pickForLayer(adjPool, rrStep);
      if (adj.z.sha !== chosen.z.sha) {
        const wMain = Math.cos(alpha * Math.PI * 0.5);
        const wAdj = Math.sin(alpha * Math.PI * 0.5);
        const mainX = finish(chosen.z, 2 ** ((key - chosen.z.key!) / 12), 20 * Math.log10(wMain), chosen.extraOff, chosen.cents);
        const adjX = finish(adj.z, 2 ** ((key - adj.z.key!) / 12), 20 * Math.log10(wAdj), adj.extraOff, adj.cents);
        mainX.blend = {
          zone: adjX.zone,
          rate: adjX.rate,
          gainDb: adjX.gainDb,
          zoneTrimDb: adjX.zoneTrimDb,
          offset: adjX.offset,
          ...(adjX.detuneCents !== undefined ? { detuneCents: adjX.detuneCents } : {}),
        };
        return mainX;
      }
    }
  }
  return mainPick;
}

/** A second desk must use another recording in the same velocity layer. */
export function pickEnsembleMate(ins: Instrument, primary: Pick, key: number | null, vel: number, opts: PickOptions = {}): Pick | undefined {
  if (key === null) return;
  let nearest: Zone | undefined;
  for (const z of ins.zones) {
    if (z.sha === primary.zone.sha || z.key === null || z.key === primary.zone.key || z.swell !== undefined ||
        z.vel[0] !== primary.zone.vel[0] || z.vel[1] !== primary.zone.vel[1] || Math.abs(z.key - key) > 6) continue;
    if (!nearest || Math.abs(z.key - key) < Math.abs(nearest.key! - key)) nearest = z;
  }
  if (!nearest) return;
  const mate = pickZone({ ...ins, zones: [nearest] }, key, vel, undefined, { ...opts, ensemble: true, rr: 0 });
  mate.offset += 0.008;
  return mate;
}

const gitBlobSha = (data: Buffer) => crypto.createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');

const run = promisify(execFile);
let ffmpeg: Promise<boolean> | undefined;
const hasFfmpeg = () => (ffmpeg ??= run('ffmpeg', ['-version'], { windowsHide: true, timeout: 10_000 }).then(() => true, () => false));

/** The cached file for a zone, if it is there. */
function cachedPath(source: string, zone: Zone): string | null {
  const dir = appPath('cache', 'sounds', source);
  for (const ext of ['.ogg', '.wav', '.m4a']) {
    const p = path.join(dir, `${zone.sha}${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Every zone in the cache, fetching what is missing (six at a time) and checking each against its hash. Returns the
 * local file of each zone by its hash, and how much was fetched.
 */
export async function ensureSounds(zones: { source: string; zone: Zone }[], opts: { proxy?: string | false; signal?: AbortSignal } = {}): Promise<{ files: Map<string, string>; fetched: number; bytes: number }> {
  const cat = catalogue();
  const files = new Map<string, string>();
  const todo: { source: string; zone: Zone }[] = [];
  for (const z of zones) {
    if (files.has(z.zone.sha)) continue;
    const hit = cachedPath(z.source, z.zone);
    if (hit) files.set(z.zone.sha, hit);
    else if (!todo.some((t) => t.zone.sha === z.zone.sha)) todo.push(z);
  }
  let bytes = 0;
  const proxy = opts.proxy ?? envProxy();
  const fetchOne = async ({ source, zone }: { source: string; zone: Zone }) => {
    const base = cat.sources[source]?.base;
    if (!base) throw new Error(`no source ${source} in the sound catalogue`);
    const url = base + zone.file.split('/').map(encodeURIComponent).join('/');
    let data: Buffer | null = null;
    for (let attempt = 0; attempt < 4 && !data; attempt++) {
      try {
        const res = await http(url, { proxy, signal: opts.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const got = Buffer.from(await res.arrayBuffer());
        if (gitBlobSha(got) !== zone.sha) throw new Error('the file does not match its hash');
        data = got;
      } catch (e) {
        if (opts.signal?.aborted || attempt === 3) throw new Error(`fetching ${zone.file}: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
    bytes += data!.length;
    const dir = appPath('cache', 'sounds', source);
    fs.mkdirSync(dir, { recursive: true });
    const ext = path.extname(zone.file).toLowerCase();
    const tmp = path.join(dir, `${zone.sha}.${crypto.randomUUID()}.part${ext}`);
    fs.writeFileSync(tmp, data!);
    const out = path.join(dir, `${zone.sha}${ext}`);
    if (ext === '.wav' && await hasFfmpeg()) {
      const opus = path.join(dir, `${zone.sha}.ogg`);
      const encoded = await run('ffmpeg', ['-v', 'error', '-y', '-i', tmp, '-c:a', 'libopus', '-b:a', '128k', tmp + '.ogg'], { windowsHide: true, timeout: 120_000, signal: opts.signal }).then(() => true, () => false);
      if (encoded) {
        fs.renameSync(tmp + '.ogg', opus);
        fs.rmSync(tmp, { force: true });
        files.set(zone.sha, opus);
        return;
      }
      fs.rmSync(tmp + '.ogg', { force: true });
      if (opts.signal?.aborted) { fs.rmSync(tmp, { force: true }); opts.signal.throwIfAborted(); }
    }
    fs.renameSync(tmp, out);
    files.set(zone.sha, out);
  };
  for (let i = 0; i < todo.length; i += 6) await Promise.all(todo.slice(i, i + 6).map(fetchOne));
  return { files, fetched: todo.length, bytes };
}
