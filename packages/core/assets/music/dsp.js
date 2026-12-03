// Shared audio DSP, reverb IR synthesis, runtime per-instrument timbre/loudness homogenizer, metering, and WAV encoder.
(() => {
  const SR = 48000;

  function biquad(type, f, q, gainDb = 0, sr = SR) {
    const fc = Math.max(20, Math.min(sr * 0.47, f));
    const w = (2 * Math.PI * fc) / sr;
    const cos = Math.cos(w);
    const sin = Math.sin(w);
    const alpha = sin / (2 * q);
    const A = Math.pow(10, gainDb / 40);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'bandpass') [b0, b1, b2, a0, a1, a2] = [alpha, 0, -alpha, 1 + alpha, -2 * cos, 1 - alpha];
    else if (type === 'highpass') [b0, b1, b2, a0, a1, a2] = [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
    else if (type === 'lowpass') [b0, b1, b2, a0, a1, a2] = [(1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
    else if (type === 'highshelf') {
      const shAlpha = (sin / 2) * Math.sqrt((A + 1 / A) * (1 / 0.9 - 1) + 2);
      const sq = 2 * Math.sqrt(A) * shAlpha;
      b0 = A * ((A + 1) + (A - 1) * cos + sq);
      b1 = -2 * A * ((A - 1) + (A + 1) * cos);
      b2 = A * ((A + 1) + (A - 1) * cos - sq);
      a0 = (A + 1) - (A - 1) * cos + sq;
      a1 = 2 * ((A - 1) - (A + 1) * cos);
      a2 = (A + 1) - (A - 1) * cos - sq;
    } else [b0, b1, b2, a0, a1, a2] = [1 + alpha * A, -2 * cos, 1 - alpha * A, 1 + alpha / A, -2 * cos, 1 - alpha / A];
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }

  function filter(x, c) {
    const [b0, b1, b2, a1, a2] = c;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
    }
    return y;
  }

  const mono = (buf) => {
    const a = buf.getChannelData(0);
    const b = buf.numberOfChannels > 1 ? buf.getChannelData(1) : a;
    const m = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) m[i] = 0.5 * (a[i] + b[i]);
    return m;
  };

  function levels(x, win, hop) {
    const n = Math.floor(win * SR);
    const h = Math.floor(hop * SR);
    const out = [];
    for (let i = 0; i + n <= x.length; i += h) {
      let s = 0;
      for (let j = i; j < i + n; j++) s += x[j] * x[j];
      out.push(10 * Math.log10(s / n + 1e-12));
    }
    return out;
  }

  // Transposed direct form II: two scalar registers per filter. An inaudible bias
  // prevents subnormal feedback states from slowing long silent stem sections.
  function biquadStep([b0, b1, b2, a1, a2]) {
    let z1 = 0, z2 = 0;
    return x => {
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2 + 1e-30;
      z2 = b2 * x - a2 * y;
      return y;
    };
  }

  function stemLevels(stem, coef, winSec, hopSec) {
    const L = stem.getChannelData(0), R = stem.numberOfChannels > 1 ? stem.getChannelData(1) : L;
    const hop = Math.floor(hopSec * SR), hops = Math.round(winSec * SR / hop);
    const full = [], band = [], step = biquadStep(coef);
    const hf = new Float64Array(hops), hb = new Float64Array(hops);
    for (let i = 0, h = 0; i + hop <= L.length; h++) {
      let f = 0, b = 0;
      for (const end = i + hop; i < end; i++) {
        const m = (L[i] + R[i]) * 0.5, y = step(m);
        f += m * m; b += y * y;
      }
      hf[h % hops] = f; hb[h % hops] = b;
      if (h + 1 >= hops) {
        let sf = 0, sb = 0;
        for (let j = 0; j < hops; j++) { sf += hf[j]; sb += hb[j]; }
        full.push(10 * Math.log10(sf / (hop * hops) + 1e-12));
        band.push(10 * Math.log10(sb / (hop * hops) + 1e-12));
      }
    }
    return { full, band };
  }

  function analyzeMaster(L, R, cols) {
    const hp = biquad('highpass', 8000, 0.7);
    const hi1 = biquadStep(hp), hi2 = biquadStep(hp);
    const sub = biquadStep(biquad('lowpass', 150, 0.707)), mud = biquadStep(biquad('bandpass', 280, 0.85));
    const mid = biquadStep(biquad('bandpass', 850, 0.8)), pres = biquadStep(biquad('bandpass', 2400, 0.8));
    const air = biquadStep(biquad('highpass', 4800, 0.707));
    const spec = Array.from({ length: 5 }, () => new Float64Array(cols));
    const steps = new Float64Array(192);
    let all = 0, high = 0, cloudy = 0, maxDb = -90, clicks = 0, lastClick = -192, prev = 0, sum = 0;
    for (let c = 0, i = 0; c < cols; c++) {
      const start = i, end = Math.floor((c + 1) * L.length / cols);
      let s = 0, b = 0, m = 0, p = 0, a = 0;
      for (; i < end; i++) {
        const x = (L[i] + R[i]) * 0.5, h = hi2(hi1(x));
        const v0 = sub(x), v1 = mud(x), v2 = mid(x), v3 = pres(x), v4 = air(x);
        all += x*x; high += h*h;
        s += v0*v0; b += v1*v1; m += v2*v2; p += v3*v3; a += v4*v4;
        const d = i ? Math.abs(x - prev) : 0, j = i % 192;
        sum += d - steps[j]; steps[j] = d; prev = x;
        const center = i - 95;
        if (center >= 96 && center + 96 < L.length && center > lastClick + 96) {
          const jump = steps[center % 192];
          if (jump > 0.12 && jump > ((sum - jump - steps[(center - 1) % 192]) / 190 + 1e-6) * 14) {
            clicks++; lastClick = center;
          }
        }
      }
      cloudy += b;
      [s, b, m, p, a].forEach((v, j) => {
        spec[j][c] = 10 * Math.log10(v / Math.max(1, end - start) + 1e-12);
        maxDb = Math.max(maxDb, spec[j][c]);
      });
    }
    return { highShare: high / Math.max(1e-12, all), mudShare: cloudy / Math.max(1e-12, all), clicks,
      specStrip: spec.map(row => Array.from(row, db => Math.max(0, Math.min(100, Math.round((db - maxDb + 36) * 100 / 36))))) };
  }

  // ITU-R BS.1770 K-weighting at 48 kHz.
  const K1 = [1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585];
  const K2 = [1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621];

  // Both loudness meters use whole 100 ms intervals of the same weighted signal.
  function loudnessEnergy(chans) {
    const hop = SR / 10;
    const energy = new Float64Array(Math.floor(chans[0].length / hop));
    for (const ch of chans) {
      const k1 = biquadStep(K1), k2 = biquadStep(K2);
      for (let b = 0, i = 0; b < energy.length; b++) {
        let sum = 0;
        const end = i + hop;
        for (; i < end; i++) { const y = k2(k1(ch[i])); sum += y * y; }
        energy[b] += sum / hop;
      }
    }
    return energy;
  }

  function kBlocks(energy, win, hop) {
    const out = [];
    for (let i = 0; i + win <= energy.length; i += hop) {
      let z = 0;
      for (let j = i; j < i + win; j++) z += energy[j];
      out.push(z / win);
    }
    return out;
  }
  const lufs = (z) => -0.691 + 10 * Math.log10(z + 1e-12);

  function integrated(energy) {
    const z = kBlocks(energy, 4, 1).filter((b) => lufs(b) > -70);
    if (!z.length) return -70;
    const mean = z.reduce((a, b) => a + b, 0) / z.length;
    const gated = z.filter((b) => lufs(b) > lufs(mean) - 10);
    return lufs(gated.reduce((a, b) => a + b, 0) / Math.max(1, gated.length));
  }

  function shortTerm(energy) {
    return kBlocks(energy, 30, 5).map(lufs);
  }

  const PHASES = 4;
  const TAPS = 12;
  const FIR = (() => {
    const out = [];
    for (let p = 0; p < PHASES; p++) {
      const row = [];
      for (let t = -TAPS / 2; t < TAPS / 2; t++) {
        const x = t + p / PHASES;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        const w = 0.5 + 0.5 * Math.cos((Math.PI * x) / (TAPS / 2 + 1));
        row.push(sinc * w);
      }
      out.push(row);
    }
    return out;
  })();

  const FIR_NORM = Math.max(...FIR.map(row => row.reduce((sum, w) => sum + Math.abs(w), 0)));

  function truePeaks(x, skipBelow = 0) {
    const out = new Float32Array(x.length);
    // Zero padding handles the two ends without a bounds branch at each tap.
    const padded = new Float32Array(x.length + TAPS - 1);
    padded.set(x, TAPS / 2 - 1);
    const [, r1, r2, r3] = FIR;
    // Bound the entire FIR support (a loud sample off-center can still overshoot).
    // Also preserve the reported global peak, even on masters far below ceiling.
    let maxSample = 0;
    if (skipBelow) for (let i = 0; i < x.length; i++) maxSample = Math.max(maxSample, Math.abs(x[i]));
    const threshold = Math.min(skipBelow, maxSample / FIR_NORM);
    let hotUntil = -1;
    for (let j = 0; j < TAPS - 1; j++) if (Math.abs(padded[j]) >= threshold) hotUntil = j;
    for (let i = 0; i < x.length; i++) {
      if (Math.abs(padded[i + TAPS - 1]) >= threshold) hotUntil = i + TAPS - 1;
      if (i > hotUntil) { out[i] = Math.abs(x[i]); continue; }
      let a = 0, b = 0, c = 0;
      for (let t = 0; t < TAPS; t++) {
        const v = padded[i + t];
        a += r1[t] * v;
        b += r2[t] * v;
        c += r3[t] * v;
      }
      out[i] = Math.max(Math.abs(x[i]), Math.abs(a), Math.abs(b), Math.abs(c));
    }
    return out;
  }

  function limit(chans, ceiling) {
    const n = chans[0].length;
    const peaks = chans.map(ch => truePeaks(ch, ceiling * 0.52));
    const need = new Float32Array(n);
    let peak = 0;
    for (let i = 0; i < n; i++) {
      let p = 0;
      for (const q of peaks) if (q[i] > p) p = q[i];
      need[i] = p > ceiling ? ceiling / p : 1;
      if (p > peak) peak = p;
    }
    if (peak <= ceiling) return { reduced: 0, peak };
    const look = Math.floor(0.005 * SR);
    const gain = new Float32Array(n);
    const dq = new Int32Array(n);
    let head = 0, tail = 0;
    for (let i = n - 1; i >= 0; i--) {
      while (tail > head && need[dq[tail - 1]] >= need[i]) tail--;
      dq[tail++] = i;
      while (dq[head] > i + look) head++;
      gain[i] = need[dq[head]];
    }
    const rel = 1 - Math.exp(-1 / (0.08 * SR));
    let g = 1;
    let reduced = 0;
    for (let i = 0; i < n; i++) {
      g = gain[i] < g ? gain[i] : g + (1 - g) * rel;
      if (g < 0.999) reduced++;
      for (const c of chans) c[i] *= g;
    }
    return { reduced: reduced / n, peak: Math.min(ceiling, peak) };
  }

  const IR_CACHE = (window.__musicIrCache = window.__musicIrCache || new Map());
  function diffuseTail(cfg, len, rng, shimmer) {
    const delays = [809, 1013, 1217, 1429, 1601, 1867, 2081, 2381];
    const lines = delays.map(d => new Float32Array(d + 6));
    const pos = new Int32Array(8), taps = new Float64Array(8), low = new Float64Array(8);
    const gains = delays.map(d => Math.exp(-6.908 * d / (SR * cfg.rt)));
    const damping = delays.map((_, k) => 1 - Math.exp(-2 * Math.PI * cfg.air * (1 - k * .035) / SR));
    const rates = delays.map((_, k) => 2 * Math.PI * (.31 + .067 * k) / SR);
    const tails = [new Float32Array(len), new Float32Array(len)];
    const start = Math.round(cfg.pre * SR), burst = Math.round(cfg.bloom * SR);
    for (let i = start; i < len; i++) {
      for (let k = 0; k < 8; k++) {
        const line = lines[k], read = pos[k] + 6 + 4 * Math.sin(rates[k] * i + k);
        const j = Math.floor(read), a = read - j;
        const x = line[j % line.length] * (1 - a) + line[(j + 1) % line.length] * a;
        taps[k] = low[k] += damping[k] * (x - low[k]);
      }
      const bloom = 1 - Math.exp(-(i - start) / burst);
      const left = taps[0] - taps[1] + taps[4] + taps[6], right = taps[2] + taps[3] - taps[5] + taps[7];
      const mid = (left + right) * .5, side = (left - right) * .5 * (cfg.width ?? 1);
      tails[0][i] = (mid + side) * bloom;
      tails[1][i] = (mid - side) * bloom;
      // Normalized Hadamard scattering conserves energy; line gains set RT60.
      for (let s = 1; s < 8; s *= 2) for (let j = 0; j < 8; j += s * 2) for (let k = j; k < j + s; k++) {
        const a = taps[k], b = taps[k + s]; taps[k] = a + b; taps[k + s] = a - b;
      }
      for (let k = 0; k < 8; k++) {
        const excitation = i - start < burst ? .14 * rng() * Math.sin(Math.PI * (i - start) / burst) : 0;
        lines[k][pos[k]] = excitation + gains[k] * taps[k] / Math.sqrt(8);
        if (++pos[k] === lines[k].length) pos[k] = 0;
      }
    }
    return tails.map(tail => {
      if (shimmer) {
        const halo = biquadStep(biquad('lowpass', 5800, .707));
        for (let i = start; i < len; i++) tail[i] += .282 * halo(tail[start + (i - start) * 2] ?? 0);
      }
      for (let i = len - 1920; i < len; i++) tail[i] *= .5 - .5 * Math.cos(Math.PI * (len - i) / 1920);
      return filter(tail, biquad('highpass', cfg.hp, .707));
    });
  }
  function roomIR(room) {
    if (IR_CACHE.has(room)) return IR_CACHE.get(room);
    const cfg = {
      plate: { rt: 1.35, pre: 0.004, bloom: 0.008, hp: 160, air: 10500 },
      shimmer: { rt: 3.2, pre: 0.022, bloom: 0.085, hp: 165, air: 9200 },
      dry: { rt: 0.34, pre: 0.006, bloom: 0.016, hp: 210, air: 6400, width: 0.7 },
      studio: { rt: 0.85, pre: 0.012, bloom: 0.032, hp: 190, air: 7800, width: 0.84 },
      salon: { rt: 1.6, pre: 0.018, bloom: 0.055, hp: 175, air: 9000, width: 0.96 },
      chamber: { rt: 1.7, pre: 0.016, bloom: 0.05, hp: 180, air: 8600, width: 0.94 },
      hall: { rt: 2.6, pre: 0.022, bloom: 0.075, hp: 165, air: 8000, width: 1.0 },
      church: { rt: 3.6, pre: 0.03, bloom: 0.095, hp: 150, air: 6800, width: 1.0 },
      cathedral: { rt: 3.6, pre: 0.03, bloom: 0.095, hp: 150, air: 6800, width: 1.0 },
    }[room] ?? { rt: 1.65, pre: 0.018, bloom: 0.052, hp: 175, air: 8400, width: 0.95 };
    const erLen = Math.floor(0.24 * SR);
    const len = Math.floor(Math.min(4.5, cfg.rt * 1.32 + cfg.pre + 0.14) * SR);
    const erChannels = [];
    const makeRng = (s0) => {
      let s = s0 >>> 0;
      return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 0x100000000) * 2 - 1;
    };
    const tails = diffuseTail(cfg, len, makeRng(135791), room === 'shimmer');
    const erTaps = [193, 409, 601, 811, 1069, 1361, 1699, 2081, 2503, 2953, 3449, 3989, 4561, 5179, 5839, 6547, 7297, 8089];
    const hpCoef = biquad('highpass', cfg.hp, 0.707);
    const erLpCoef = biquad('lowpass', 6900, 0.6);
    for (let ch = 0; ch < 2; ch++) {
      const rc = makeRng(ch === 0 ? 246813 : 975317);
      const er = new Float32Array(erLen);
      const pulseLen = Math.floor(0.0012 * SR);
      for (let k = 0; k < erTaps.length; k++) {
        const skew = ch === 0 ? (k % 2 === 0 ? 1 : 1.07) : (k % 2 === 0 ? 1.09 : 0.96);
        const at = Math.floor(erTaps[k] * skew);
        const amp = 0.45 * Math.pow(0.86, k) * ((k + ch) % 2 === 0 ? 1 : -0.92);
        let wall = 0;
        const absorption = 0.82 / (1 + 0.18 * k);
        for (let p = 0; p < pulseLen && at + p < erLen; p++) {
          const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * p) / pulseLen);
          wall += absorption * (rc() - wall);
          er[at + p] += amp * w * (0.7 + 0.24 * wall + 0.12 * Math.cos(2 * Math.PI * 380 * p / SR));
        }
      }
      erChannels.push(filter(filter(er, erLpCoef), hpCoef));
    }
    const ir = { erL: erChannels[0], erR: erChannels[1], tailL: tails[0], tailR: tails[1] };
    IR_CACHE.set(room, ir);
    return ir;
  }

  /**
   * Decodes every sample buffer, corrects spaced-mic phase inversions and L/R drift,
   * and homogenizes per-instrument zone spectral tilt and steady-state perceived loudness
   * so adjacent pitches walk smoothly with one studio-calibrated voice.
   */
  // Standalone HTML jobs may predate the scheduled part.bowed flag.
  const isBowed = name => ['violin', 'viola', 'strings', 'spiccato', 'cello'].includes(name);
  const ZONE_CACHE = (window.__musicZoneCache = window.__musicZoneCache || new Map());
  const putZoneLru = (k, v) => {
    if (ZONE_CACHE.has(k)) ZONE_CACHE.delete(k);
    ZONE_CACHE.set(k, v);
    while (ZONE_CACHE.size > 160) {
      const oldest = ZONE_CACHE.keys().next().value;
      if (oldest === undefined) break;
      ZONE_CACHE.delete(oldest);
    }
  };

  async function decodeAndHomogenize(parts, baseUrl = '') {
    const ctx = new OfflineAudioContext(2, SR, SR);
    const urlMeta = new Map();
    for (const p of parts) {
      if (p.unpitched) continue;
      for (const n of p.notes) {
        if (n.url && !urlMeta.has(n.url)) {
          urlMeta.set(n.url, {
            group: `${p.instrument ?? p.role}|${n.layerGroup ?? n.cc1Layer ?? 'main'}`,
            bowed: p.bowed ?? isBowed(p.instrument),
            zoneKey: n.zoneKey ?? null,
            offset: n.offset ?? 0,
            calibDb: n.calibDb ?? 0,
          });
        }
      }
    }
    const allUrls = [...new Set(parts.flatMap((p) => p.notes.map((n) => n.url).filter(Boolean)))];
    const buffers = new Map();
    const tiltMap = new Map();
    const gainCorrMap = new Map();
    const measures = new Map();
    const bandDb = (sig, fc, q) => {
      const y = filter(sig, biquad('bandpass', fc, q));
      let s = 0;
      for (let i = 0; i < y.length; i++) s += y[i] * y[i];
      return 10 * Math.log10(s / Math.max(1, y.length) + 1e-18);
    };
    // Dünnwald Guarneri corpus + Coles 4038 studio ribbon transfer: strictly subtractive de-harshing across 1.9-5.8 kHz ear-canal & steel-bridge glare without makeup-pumping shrill samples.
    const sculptBowedInPlace = (buf, zoneKey, offsetSec) => {
      const m = mono(buf);
      const st = Math.min(Math.max(0, Math.floor((offsetSec + 0.06) * SR)), Math.max(0, m.length - 4096));
      const end = Math.min(m.length, st + Math.floor(0.6 * SR));
      if (end - st < 2048) return;
      const probe = m.subarray(st, end);
      const zk = zoneKey ?? 69;
      const f0 = 440 * Math.pow(2, (zk - 69) / 12);
      const refCut = Math.max(880, Math.min(1550, f0 * 1.32));
      const refCoef = biquad('lowpass', refCut, 0.707);
      const core = filter(probe, refCoef);
      let cSum = 0;
      for (let i = 0; i < core.length; i++) cSum += core[i] * core[i];
      const coreDb = 10 * Math.log10(cSum / Math.max(1, core.length) + 1e-18);
      const lowStr = zk < 55;
      const g2400 = lowStr ? 0 : Math.max(-5.2, Math.min(0, (-8.0 - (bandDb(probe, 2400, 0.95) - coreDb)) * 0.75));
      const g3350 = Math.max(-7.5, Math.min(0, ((lowStr ? -13.5 : -11.4) - (bandDb(probe, 3350, 0.92) - coreDb)) * 0.82));
      const g4650 = Math.max(-6.8, Math.min(0, ((lowStr ? -18.5 : -16.8) - (bandDb(probe, 4650, 0.90) - coreDb)) * 0.80));
      const g6200 = Math.max(-5.5, Math.min(0, ((lowStr ? -24.0 : -22.2) - (bandDb(probe, 6200, 0.85) - coreDb)) * 0.75));
      const stages = [];
      if (g2400 < -0.35) stages.push(biquad('peaking', 2400, 0.95, g2400));
      if (g3350 < -0.35) stages.push(biquad('peaking', 3350, 0.92, g3350));
      if (g4650 < -0.35) stages.push(biquad('peaking', 4650, 0.90, g4650));
      if (g6200 < -0.35) stages.push(biquad('highshelf', 5800, 0.707, g6200));
      stages.push(biquad('lowpass', lowStr ? 11200 : 12400, 0.56));
      for (let ch = 0; ch < buf.numberOfChannels; ch++) {
        const d = buf.getChannelData(ch);
        let y = d;
        for (const c of stages) y = filter(y, c);
        d.set(y);
      }
      const postCore = filter(mono(buf).subarray(st, end), refCoef);
      let postCSum = 0;
      for (let i = 0; i < postCore.length; i++) postCSum += postCore[i] * postCore[i];
      const makeup = Math.min(1.16, Math.max(0.84, Math.sqrt((cSum + 1e-15) / (postCSum + 1e-15))));
      if (Math.abs(makeup - 1) > 0.01) {
        for (let ch = 0; ch < buf.numberOfChannels; ch++) {
          const d = buf.getChannelData(ch);
          for (let i = 0; i < d.length; i++) d[i] *= makeup;
        }
      }
    };

    await Promise.all(
      allUrls.map(async (u) => {
        const meta = urlMeta.get(u);
        const sculpted = Boolean(meta?.bowed && (meta.zoneKey === null || meta.zoneKey >= 36));
        const cacheKey = `v18b:${u}|${sculpted ? 1 : 0}|${meta ? `${meta.zoneKey ?? 'n'}:${meta.offset}` : 'raw'}`;
        const hit = ZONE_CACHE.get(cacheKey);
        if (hit) {
          putZoneLru(cacheKey, hit);
          buffers.set(u, hit.buf);
          if (meta && hit.kDb !== null && hit.tiltDb !== null) {
            measures.set(u, { group: meta.group, effDb: hit.kDb + meta.calibDb, tiltDb: hit.tiltDb, sculpted });
          }
          return;
        }
        const fetchUrl = baseUrl && u.startsWith('/') ? `${baseUrl}${u}` : u;
        const r = await fetch(fetchUrl);
        if (!r.ok) throw new Error(`could not load ${u}: ${r.status}`);
        const buf = await ctx.decodeAudioData(await r.arrayBuffer());
        if (buf.numberOfChannels >= 2) {
          const L = buf.getChannelData(0);
          const R = buf.getChannelData(1);
          let sL = 0, sR = 0, sLR = 0;
          for (let i = 0; i < L.length; i++) {
            sL += L[i] * L[i];
            sR += R[i] * R[i];
            sLR += L[i] * R[i];
          }
          const corr = sLR / Math.sqrt(Math.max(1e-18, sL * sR));
          const flip = corr < -0.15 ? -1 : 1;
          const rmsL = Math.sqrt(sL / Math.max(1, L.length));
          const rmsR = Math.sqrt(sR / Math.max(1, R.length));
          const ratio = rmsL > 1e-6 && rmsR > 1e-6 ? rmsR / rmsL : 1;
          const gL = ratio > 1.19 ? Math.sqrt(ratio / 1.15) : ratio < 0.84 ? Math.sqrt(ratio / 0.87) : 1;
          const gR = (1 / gL) * flip;
          if (flip < 0 || Math.abs(gL - 1) > 0.01) {
            for (let i = 0; i < L.length; i++) {
              L[i] *= gL;
              R[i] *= gR;
            }
          }
        }
        if (sculpted) sculptBowedInPlace(buf, meta.zoneKey, meta.offset);
        buffers.set(u, buf);
        let kDb = null, tiltDb = null;
        if (meta) {
          const m = mono(buf);
          const start = Math.min(Math.max(0, Math.floor((meta.offset + 0.04) * SR)), Math.max(0, m.length - 2048));
          const end = Math.min(m.length, start + Math.floor(0.45 * SR));
          if (end - start >= 1024) {
            const slice = m.subarray(start, end);
            const kW = filter(filter(slice, K1), K2);
            const splitHz = meta.zoneKey !== null
              ? Math.min(3400, Math.max(1100, 440 * Math.pow(2, (meta.zoneKey - 69) / 12) * 2.2))
              : 1650;
            const hi = filter(slice, biquad('highpass', splitHz, 0.707));
            const lo = filter(slice, biquad('lowpass', splitHz, 0.707));
            let eK = 0, eHi = 0, eLo = 0;
            for (let i = 0; i < slice.length; i++) {
              eK += kW[i] * kW[i];
              eHi += hi[i] * hi[i];
              eLo += lo[i] * lo[i];
            }
            kDb = 10 * Math.log10(eK / slice.length + 1e-12);
            tiltDb = 10 * Math.log10((eHi + 1e-12) / (eLo + 1e-12));
            measures.set(u, { group: meta.group, effDb: kDb + meta.calibDb, tiltDb, sculpted });
          }
        }
        putZoneLru(cacheKey, { buf, kDb, tiltDb });
      }),
    );

    const groups = new Map();
    for (const [u, ms] of measures.entries()) {
      const arr = groups.get(ms.group);
      if (arr) arr.push({ u, ...ms });
      else groups.set(ms.group, [{ u, ...ms }]);
    }
    const median = (xs) => {
      const s = [...xs].sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    };
    for (const arr of groups.values()) {
      if (arr.length < 2) continue;
      const medDb = median(arr.map((x) => x.effDb));
      const medTilt = median(arr.map((x) => x.tiltDb));
      for (const item of arr) {
        // Pull outlier zones gently toward the instrument's median perceived loudness (+-3.8 dB) and brightness (+-3.0 dB; bowed strings already multi-band sculpted).
        const dGain = Math.max(-3.8, Math.min(3.8, (medDb - item.effDb) * 0.65));
        const dTilt = item.sculpted ? 0 : Math.max(-3.0, Math.min(3.0, (medTilt - item.tiltDb) * 0.52));
        if (Math.abs(dGain) >= 0.4) gainCorrMap.set(item.u, dGain);
        if (Math.abs(dTilt) >= 0.5) tiltMap.set(item.u, dTilt);
      }
    }
    return { buffers, tiltMap, gainCorrMap };
  }

  function wav24(chans) {
    const n = chans[0].length;
    const ch = chans.length;
    const bytes = n * ch * 3;
    const buf = new ArrayBuffer(44 + bytes);
    const v = new DataView(buf);
    const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, 'RIFF');
    v.setUint32(4, 36 + bytes, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, ch, true);
    v.setUint32(24, SR, true);
    v.setUint32(28, SR * ch * 3, true);
    v.setUint16(32, ch * 3, true);
    v.setUint16(34, 24, true);
    str(36, 'data');
    v.setUint32(40, bytes, true);
    const u8 = new Uint8Array(buf);
    let o = 44;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < ch; c++) {
        const s = Math.max(-1, Math.min(1, chans[c][i]));
        const q = Math.round(s * 0x7fffff);
        u8[o++] = q & 0xff;
        u8[o++] = (q >> 8) & 0xff;
        u8[o++] = (q >> 16) & 0xff;
      }
    }
    return buf;
  }

  window.__musicDsp = { SR, isBowed, biquad, biquadStep, filter, mono, levels, stemLevels, analyzeMaster, loudnessEnergy, integrated, shortTerm, truePeaks, limit, roomIR, decodeAndHomogenize, wav24 };
})();
