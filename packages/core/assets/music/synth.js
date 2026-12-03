// Offline voices: one exciter, delay line or oscillator bank per sounding note.
(() => {
  const tau = 2 * Math.PI, sin = Math.sin, exp = Math.exp;
  const hz = key => 440 * 2 ** ((key - 69) / 12);
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const wave = p => sin(tau * p);
  const SYNTH_PRESETS = {
    'acoustic guitar': { voice: string, modes: [98, 204, 410, 780, 1650], release: .25 },
    'nylon guitar': { voice: string, modes: [92, 188, 390, 690], release: .22 },
    koto: { voice: string, modes: [135, 285, 615, 1230], release: .38 },
    'electric guitar': { voice: string, drive: .55 }, 'lead guitar': { voice: string, drive: .82, vibrato: .55 },
    'electric bass': { voice: string, drive: .28 },
    'modeled violin': { voice: bowed, attack: .035, modes: [278, 462, 554, 1180, 2240, 3150], vibrato: .5 },
    'modeled cello': { voice: bowed, attack: .05, modes: [105, 196, 365, 720, 1480], vibrato: .45 },
    epiano: { voice: modal, release: .32 }, 'crystal bell': { voice: modal, release: .9 },
    supersaw: { voice: analog }, 'analog pad': { voice: analog, attack: .18, release: .48 },
    'synth pluck': { voice: analog, attack: .005 }, 'synth brass': { voice: analog, attack: .05 },
    'sub bass': { voice: sub, drive: .18 }, 'reese bass': { voice: analog },
    kick: { voice: kit, release: .18 }, snare: { voice: kit, release: .17 }, hihat: { voice: kit, release: .16 },
    clap: { voice: kit }, taiko: { voice: kit, release: .48 }, braam: { voice: kit, release: .48 }, riser: { voice: kit },
  };
  function canonical(name) {
    const k = String(name).trim().toLowerCase().replace(/[-\s]+/g, ' ');
    return window.__musicNames?.[k] ?? k;
  }
  const isSynthInstrument = name => Object.hasOwn(SYNTH_PRESETS, canonical(name));
  const section = (sr, type, f, q = .707, db = 0) => window.__musicDsp.biquadStep(window.__musicDsp.biquad(type, f, q, db, sr));
  function body(v) {
    const modes = (v.preset.modes ?? []).map((f, i) => section(v.sr, 'bandpass', f, 3 + i));
    return x => {
      let sum = x * .72;
      for (let i = 0; i < modes.length; i++) sum += modes[i](x) * (.85 / (1 + .34 * i));
      return sum;
    };
  }
  // Linear upsampling before nonlinear stages; integrate both half-samples with loudness compensation.
  function tube(drive, stages) {
    let prev = 0;
    const trim = 1 / (1 + drive * (.42 + .28 * stages));
    const shape = x => {
      for (let i = 0; i < stages; i++) {
        const bias = i % 2 ? -.12 : .09;
        x = Math.tanh(x * (1 + drive * 2.5) + bias) - Math.tanh(bias);
      }
      return x * trim;
    };
    return x => { const y = (shape((prev + x) * .5) + shape(x)) * .5; prev = x; return y; };
  }
  // Smooth 4-point Hermite fractional delay (C1-continuous across integer boundaries during glide & vibrato).
  function guide(v) {
    const size = Math.ceil(v.sr / Math.min(v.f0, v.startHz) * 1.18) + 12;
    const ring = new Float32Array(size);
    let head = 0;
    const tap = d => ring[(head + size - clamp(Math.floor(d), 1, size - 1)) % size];
    const read = d => {
      const dc = clamp(d, 2, size - 3);
      const i0 = Math.floor(dc), f = dc - i0;
      const xm1 = tap(i0 - 1), x0 = tap(i0), x1 = tap(i0 + 1), x2 = tap(i0 + 2);
      const c0 = x0, c1 = .5 * (x1 - xm1);
      const c2 = xm1 - 2.5 * x0 + 2 * x1 - .5 * x2;
      const c3 = .5 * (x2 - xm1) + 1.5 * (x0 - x1);
      return ((c3 * f + c2) * f + c1) * f + c0;
    };
    return { tap, read, write(x) { ring[head] = x; if (++head === size) head = 0; } };
  }
  function string(v) {
    const bass = v.name === 'electric bass', lead = v.name === 'lead guitar';
    const electric = bass || lead || v.name === 'electric guitar', nylon = v.name === 'nylon guitar';
    const koto = v.name === 'koto', mute = v.mute, sr = v.sr;
    const string = guide(v), wood = body(v), amp = tube(v.drive, bass ? 1 : 3);
    const cab = electric && !bass ? [section(sr, 'highpass', 78), section(sr, 'peaking', 115, .85, 3.2),
      section(sr, 'peaking', 430, .9, -2.8), section(sr, 'peaking', lead ? 1650 : 2050, .95, lead ? 2.4 : 2.8),
      section(sr, 'lowpass', lead ? 3900 : 4600), section(sr, 'lowpass', lead ? 4200 : 4900)] : [];
    if (lead) cab.push(section(sr, 'peaking', 780, .85, 2.3));
    if (mute) cab.push(section(sr, 'lowpass', 890), section(sr, 'peaking', 120, 1.1, 4));
    const period = Math.max(4, Math.round(sr / v.startHz)), pos = .18 - .08 * (v.sound.brightness ?? 0);
    const noise = new Float32Array(period), offset = Math.round(period * pos);
    let last = 0;
    for (let i = 0; i < period; i++) noise[i] = last += (nylon ? .12 : .58) * (v.noise() - last);
    let damping = 0;
    const pole = mute ? .83 : nylon ? .39 : .16;
    return (t, f) => {
      if (koto) f *= 2 ** (.18 / 12 * Math.max(0, 1 - t / .035));
      const d = sr / f, y = string.read(Math.max(2, d - pole / (1 - pole)));
      const i = Math.round(t * sr);
      const excite = i < period ? .6 * (i / period < pos ? i / period / pos : (1 - i / period) / (1 - pos)) - .3 +
        (koto ? .72 : nylon ? .16 : .38) * (noise[i] - noise[(i + offset) % period]) : 0;
      damping = (1 - pole) * y + pole * damping;
      string.write(excite + damping * exp(-1 / (f * (mute ? .065 : lead ? 3.5 : bass ? 1.8 : 1.1))));
      let out = y;
      if (electric) {
        const pickup = string.tap(d * (lead ? .27 : .12)) - string.tap(d * .67);
        out = amp(.75 * y + .38 * pickup);
        for (const filter of cab) out = filter(out);
      } else out = wood(y);
      v.l = v.r = out;
    };
  }
  function bowed(v) {
    if (v.art === 'pizz') return string(v);
    const wire = guide(v), wood = body(v), rosin = section(v.sr, 'bandpass', 1900, .8);
    const bridge = section(v.sr, 'highshelf', 1970, .8, -6);
    let phase = 0, lp = 0;
    return (t, f) => {
      phase = (phase + f / v.sr) % 1;
      // Stick during the long upstroke; release quickly as bow/string velocity diverges.
      const velocity = phase < .88 ? phase / .88 : (1 - phase) / .12;
      const delayed = wire.read(v.sr / f - .4);
      const friction = Math.tanh((velocity - .5 - delayed) * 2.1);
      lp += .72 * (.76 * delayed + .31 * friction - lp);
      wire.write(lp);
      v.l = v.r = bridge(wood(.65 * lp + .31 * wave(phase - .22) + .06 * rosin(v.noise()) * exp(-t / .035)));
    };
  }
  function modal(v) {
    let phase = 0;
    const bark = tube(.32 + v.vel * .48, 1), glass = v.name === 'crystal bell';
    const ratios = glass ? [1, 2.756, 5.404, 8.93] : [1, 2, 7.09, 14.2];
    const amps = glass ? [.85, .28, .16, .09] : [.86, .21, .24 * v.vel, .12 * v.vel];
    const decay = glass ? [1.6, 1.05, .58, .38] : [1.7, .8, .17, .075];
    return (t, f) => {
      phase += f / v.sr;
      let l = 0, r = 0;
      for (let k = 0; k < ratios.length; k++) {
        if (ratios[k] * f >= .46 * v.sr) continue;
        const p = phase * ratios[k], a = amps[k] * exp(-t / decay[k]);
        l += a * wave(p); r += a * wave(p * (glass ? 1 + .00035 * k : 1));
      }
      if (!glass) {
        const x = bark(l), pan = .12 * wave(4.3 * t);
        l = x * (1 - pan); r = x * (1 + pan);
      }
      v.l = l; v.r = r;
    };
  }
  function blep(p, d) {
    if (p < d) { const x = p / d; return 2 * x - x * x - 1; }
    if (p > 1 - d) { const x = (p - 1) / d; return x * x + 2 * x + 1; }
    return 0;
  }
  const saw = (p, d) => 2 * p - 1 - blep(p, d);
  // Topology-preserving state-variable filter, two integrators per section.
  function svf() {
    let s1 = 0, s2 = 0;
    return (x, g, k) => {
      const hp = (x - (k + g) * s1 - s2) / (1 + g * (g + k));
      const bp = g * hp + s1, lp = g * bp + s2;
      s1 = g * hp + bp; s2 = g * bp + lp; return lp;
    };
  }
  function analog(v) {
    const pad = v.name === 'analog pad', pluck = v.name === 'synth pluck', brass = v.name === 'synth brass', reese = v.name === 'reese bass';
    const count = v.name === 'supersaw' ? 1 + 2 * Math.round(3 * (v.sound.unison ?? 1)) : 2;
    const positions = Array.from({ length: count }, (_, i) => count === 1 ? 0 : 2 * i / (count - 1) - 1);
    const phases = positions.map((_, i) => i * .217 % 1), detune = v.sound.detune ?? .62;
    const ratios = positions.map(x => 2 ** (x * detune * (reese ? 22 : 17) / 1200));
    const filters = [svf(), svf(), svf(), svf()], k = 1 / (.707 + (v.sound.resonance ?? .07) * 8.3);
    const isolate = [section(v.sr, 'highpass', 145), section(v.sr, 'highpass', 145)];
    let pSub = 0;
    return (t, f) => {
      let l = 0, r = 0;
      if (brass) f *= 2 ** (-.42 * exp(-t / .048) / 12);
      for (let i = 0; i < count; i++) {
        const d = Math.min(.44, f * ratios[i] / v.sr * (pad ? 1 + .0014 * wave(t * .28 + i * .45) : 1));
        const p = phases[i] = (phases[i] + d) % 1;
        let x = saw(p, d);
        if (pad && i === 1) x -= saw((p + .48 + .12 * wave(t * .41)) % 1, d);
        l += x * (1 - .7 * positions[i]); r += x * (1 + .7 * positions[i]);
      }
      const cutoff = (pad ? 2200 : reese ? 1450 : 3100) * (.65 + v.vel * .65) *
        (pluck ? .09 + 1.12 * exp(-t / .095) : brass ? .15 + .85 * (1 - exp(-t / .048)) : 1 + .48 * exp(-t / .23));
      const g = Math.tan(Math.PI * Math.min(v.sr * .43, cutoff) / v.sr);
      l = filters[1](filters[0](l / Math.sqrt(count), g, k), g, 1.414);
      r = filters[3](filters[2](r / Math.sqrt(count), g, k), g, 1.414);
      if (reese) {
        pSub = (pSub + f / v.sr) % 1;
        const mid = (l + r) * .19 + .8 * wave(pSub);
        const side = isolate[1](isolate[0]((l - r) * .36));
        l = mid + side; r = mid - side;
      }
      const env = pluck ? exp(-t / .32) : 1;
      v.l = l * env; v.r = r * env;
    };
  }
  function sub(v) {
    let p = 0;
    const warmth = tube(v.drive, 1);
    return (t, f) => {
      p += f * 2 ** (14 / 12 * Math.max(0, 1 - t / .028) ** 2) / v.sr;
      v.l = v.r = warmth(wave(p) + v.drive * .4 * wave(2 * p)) * exp(-t / 3.2);
    };
  }
  function kit(v) {
    const shell = section(v.sr, 'bandpass', 1100, .84), wires = [0, 1].map(() => section(v.sr, 'highpass', 1750));
    const metal = section(v.sr, 'highpass', 6500), sweep = svf();
    const cymbals = [209, 303, 421, 547, 673, 829], phases = cymbals.map(() => 0);
    const haas = new Float32Array(Math.ceil(v.sr * .004));
    let phase = 0, head = 0;
    return (t, f) => {
      let x = 0, side = 0;
      const noise = v.noise();
      switch (v.name) {
        case 'kick':
          phase += (47 + 121 * exp(-t / .033)) / v.sr;
          x = Math.tanh(1.7 * wave(phase) * exp(-t / .145) + noise * .18 * exp(-t / .003)); break;
        case 'snare':
          x = (.68 * wave(t * 186) + .33 * wave(t * 332)) * exp(-t / .082) + .43 * wires[0](noise) * exp(-t / .09);
          side = .18 * wires[1](v.noise()) * exp(-t / .084); break;
        case 'hihat': {
          for (let i = 0; i < phases.length; i++) {
            const d = cymbals[i] / v.sr, p = phases[i] = (phases[i] + d) % 1;
            x += saw(p, d) - saw((p + .5) % 1, d);
          }
          x = metal(x * .65 + .2 * noise) * exp(-3 * t / (v.art === 'open' ? .38 : .048)); break;
        }
        case 'clap': {
          const age = t < .033 ? t % .011 : t - .033;
          const burst = (1 - exp(-age / .0009)) * exp(-age / (t < .033 ? .0027 : .075));
          x = shell(noise) * burst * 2.5; side = (haas[head] - x) * .4;
          haas[head] = x; head = (head + 1) % haas.length; break;
        }
        case 'taiko':
          x = .8 * wave(62 * t + .18 * (1 - exp(-t / .04))) * exp(-t / .34) + .36 * wave(118 * t) * exp(-t / .095);
          side = .18 * wave(119.4 * t) * exp(-t / .18) + noise * .08 * exp(-t / .014); break;
        case 'braam':
          phase += f * (1 + .11 * exp(-t / .2)) / v.sr;
          x = .57 * wave(phase / 2) + .67 * Math.tanh(1.8 * (wave(phase) + .37 * wave(3 * phase)));
          side = .13 * wave(phase * 2.012); break;
        case 'riser': {
          const u = Math.min(1, t / v.dur), freq = 90 * 2 ** (4.8 * u);
          phase = (phase + freq / v.sr) % 1;
          x = sweep(.44 * saw(phase, freq / v.sr) + noise, Math.tan(Math.PI * Math.min(.4, 250 * 32 ** u / v.sr)), .9) * u;
          break;
        }
      }
      v.l = x + side; v.r = x - side;
    };
  }
  function renderNoteBuffer(ctx, spec) {
    const name = canonical(spec.instrument), preset = SYNTH_PRESETS[name];
    if (!preset) throw new Error(`Unknown synth instrument: ${spec.instrument}`);
    const sr = ctx.sampleRate, sound = spec.sound ?? {}, key = spec.key ?? (name === 'braam' ? 38 : 60);
    const art = spec.articulation ?? (/^open[- ]hat$/i.test(spec.instrument) ? 'open' : undefined);
    const mute = ['spiccato', 'mute'].includes(art) || spec.gate <= .48;
    const dur = Math.max(.005, spec.dur ?? .5), vel = clamp((spec.vel ?? 80) / 127, .008, 1);
    const attack = sound.attack ?? (mute ? .002 : preset.attack ?? .003);
    const release = name === 'riser' ? 0 : sound.release ?? (mute ? .034 : preset.release ?? .1);
    const length = Math.ceil((dur + release) * sr), buffer = ctx.createBuffer(2, length, sr);
    const l = buffer.getChannelData(0), r = buffer.getChannelData(1);
    let seed = ((key + 1) * 65537 + Math.round(vel * 127) * 47 + (spec.seed ?? 0)) >>> 0;
    const v = { name, preset, sound, dur, vel, art, mute, sr, f0: hz(key), startHz: hz(spec.glideFromPitch ?? key),
      drive: sound.drive ?? (/^clean[- ]guitar$/i.test(spec.instrument) ? .12 : preset.drive ?? 0), l: 0, r: 0,
      noise: () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2147483648 - 1) };
    const tick = preset.voice(v), vib = sound.vibrato ?? preset.vibrato ?? 0;
    // Raw AudioBuffer clients have no mixer. Apply the same static tone/width
    // controls here only in that case; the workstation automates them on its bus.
    const channelTone = () => {
      const filters = [];
      if (sound.warmth) filters.push(section(sr, 'peaking', 220, .8, sound.warmth * 6));
      if (sound.brightness) filters.push(section(sr, 'highshelf', 2400, .7, sound.brightness * 6));
      if (sound.drive && preset.drive === undefined) filters.push(tube(sound.drive, 1));
      if (sound.cutoff || sound.resonance) filters.push(section(sr, 'lowpass', sound.cutoff ?? 18000, .7 + 8.3 * (sound.resonance ?? 0)));
      return filters;
    };
    const toneL = spec.partBus ? [] : channelTone(), toneR = spec.partBus ? [] : channelTone();
    const width = spec.partBus ? 1 : sound.width ?? 1, pan = spec.partBus ? 0 : sound.pan ?? 0;
    const panL = Math.sqrt(1 - pan), panR = Math.sqrt(1 + pan);
    const glide = Math.max(.001, spec.glideSec ?? .08), pitchRatio = v.startHz / v.f0;
    for (let i = 0; i < length; i++) {
      const t = i / sr, g = t < glide && pitchRatio !== 1 ? pitchRatio ** (1 - t / glide) : 1;
      const cents = vib && t > .12 ? vib * 33 * Math.min(1, (t - .12) / .22) * wave(5.6 * t) : 0;
      tick(t, v.f0 * g * (cents ? 2 ** (cents / 1200) : 1));
      const tail = t <= dur ? 1 : Math.max(0, 1 - (t - dur) / release) ** 2;
      const atkEnv = t < attack ? .5 - .5 * Math.cos(Math.PI * t / attack) : 1;
      const envelope = atkEnv * tail * Math.min(1, (length - 1 - i) / (.002 * sr));
      const trem = art === 'tremolo' ? .72 + .28 * wave(t * 9) : 1;
      const gain = envelope * trem * (.1 + .30 * vel ** 1.4);
      for (const filter of toneL) v.l = filter(v.l);
      for (const filter of toneR) v.r = filter(v.r);
      const mid = (v.l + v.r) * .5, side = (v.l - v.r) * .5 * width;
      l[i] = gain * (mid + side) * panL; r[i] = gain * (mid - side) * panR;
    }
    return buffer;
  }
  window.__musicSynth = { SYNTH_PRESETS, renderNoteBuffer, isSynthInstrument };
})();
