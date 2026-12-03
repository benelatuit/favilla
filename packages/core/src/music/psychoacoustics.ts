/**
 * Psychoacoustic ear-perception models for non-hearing LLM evaluation:
 * - ISO 226:2023 outer + middle ear transfer weighting (captures the +12.4 dB 2.8-4.2 kHz ear-canal horn resonance
 *   where close-miked steel strings stab human ears even when unweighted full-mix power looks modest).
 * - Zwicker psychoacoustic sharpness (acum) over Bark critical-band rate.
 * - Active-window P90 peak ear-glare tracking so intermittent upper-register screech never hides behind quiet intros.
 */

export interface PsychoacousticBins {
  earPowerWeight: Float64Array;
  bark: Float64Array;
  zwickerWeight: Float64Array;
  isWarmCore: Uint8Array;
  isEarGlare: Uint8Array;
}

export interface PsychoacousticMetrics {
  /** ISO-226 ear-weighted 2.2-4.8 kHz glare relative to 180-1850 Hz warm body/fundamental in dB (concert target <= -7.5 dB). */
  earGlareDb: number;
  /** 90th-percentile worst 85 ms active-frame ear-glare in dB (catches climax high-violin stabs). */
  peakEarGlareDb: number;
  /** Zwicker sharpness in acum (warm orchestral master ~0.95-1.35 acum; >1.55 acum reads piercing/thin). */
  sharpnessAcum: number;
}

/** Smooth parametric fit to ISO 226:2023 60-phon outer/middle-ear gain relative to 500 Hz (dB). */
export function isoEarGainDb(hz: number): number {
  if (hz < 30) return -32;
  const lowRoll = hz < 350 ? -12 * Math.pow(Math.log2(350 / hz), 1.15) : 0;
  const canalHorn = 12.4 * Math.exp(-0.5 * Math.pow(Math.log2(hz / 3250) / 0.58, 2));
  const pinnaDip = -2.0 * Math.exp(-0.5 * Math.pow(Math.log2(hz / 1050) / 0.45, 2));
  const airRoll = hz > 4800 ? -8.5 * Math.pow(Math.log2(hz / 4800), 1.35) : 0;
  return lowRoll + canalHorn + pinnaDip + airRoll;
}

/** Precomputes per-FFT-bin ISO-226 ear weights and Bark/Zwicker sharpness tables once per analysis. */
export function buildPsychoacousticBins(fftSize: number, sampleRate: number): PsychoacousticBins {
  const half = fftSize >> 1;
  const earPowerWeight = new Float64Array(half);
  const bark = new Float64Array(half);
  const zwickerWeight = new Float64Array(half);
  const isWarmCore = new Uint8Array(half);
  const isEarGlare = new Uint8Array(half);

  for (let k = 1; k < half; k++) {
    const hz = (k * sampleRate) / fftSize;
    earPowerWeight[k] = Math.pow(10, isoEarGainDb(hz) / 10);
    const z = 13 * Math.atan(0.00076 * hz) + 3.5 * Math.atan(Math.pow(hz / 7500, 2));
    bark[k] = z;
    zwickerWeight[k] = z < 15.8 ? 1 : 0.066 * Math.exp(0.171 * z);
    if (hz >= 180 && hz < 1850) isWarmCore[k] = 1;
    else if (hz >= 2200 && hz <= 4850) isEarGlare[k] = 1;
  }
  return { earPowerWeight, bark, zwickerWeight, isWarmCore, isEarGlare };
}

export function finalizePsychoacoustics(
  sumWarmEar: number,
  sumGlareEar: number,
  sumWeightedBark: number,
  sumEarMag: number,
  frameEarGlareDb: number[],
): PsychoacousticMetrics {
  const earGlareDb = sumWarmEar > 1e-15 && sumGlareEar > 1e-18
    ? +(10 * Math.log10(sumGlareEar / sumWarmEar)).toFixed(1)
    : -60;
  let peakEarGlareDb = earGlareDb;
  if (frameEarGlareDb.length > 0) {
    const sorted = [...frameEarGlareDb].sort((a, b) => a - b);
    peakEarGlareDb = +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))].toFixed(1);
  }
  const sharpnessAcum = sumEarMag > 1e-12 ? +(0.11 * (sumWeightedBark / sumEarMag)).toFixed(2) : 0;
  return { earGlareDb, peakEarGlareDb, sharpnessAcum };
}

export function diagnoseEarHarshness(
  glarePct: number,
  corePct: number,
  centroidHz: number,
  psy: PsychoacousticMetrics,
): string | null {
  if (
    glarePct >= 5.2 ||
    (glarePct >= 4.2 && glarePct > corePct * 0.36) ||
    psy.earGlareDb >= -5.6 ||
    (psy.peakEarGlareDb >= -4.9 && (psy.sharpnessAcum >= 1.46 || centroidHz >= 1780 || glarePct >= 1.1)) ||
    (psy.peakEarGlareDb >= -1.2 && glarePct >= 3.0) ||
    (psy.sharpnessAcum >= 1.50 && centroidHz >= 1820) ||
    (centroidHz >= 2250 && glarePct >= 3.6)
  ) {
    return `WARN: piercing/harsh 2.2-4.8 kHz ear-canal glare (glare ${glarePct}%, earGlare ${psy.earGlareDb} dB / peak ${psy.peakEarGlareDb} dB, sharpness ${psy.sharpnessAcum} acum, centroid ${centroidHz} Hz)`;
  }
  return null;
}
