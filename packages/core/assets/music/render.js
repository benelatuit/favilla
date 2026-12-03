// Runs inside Chromium via music.ts: renders stems, mixes in 3-plane stage depth, masters, and measures.
// Core DSP, IR synthesis, zone homogenization, metering, and WAV encoding live in dsp.js (window.__musicDsp).
(() => {
  const { SR, biquad, analyzeMaster, stemLevels, loudnessEnergy, integrated, shortTerm, limit, roomIR, decodeAndHomogenize, wav24 } = window.__musicDsp;

  function connectNotes(ctx, output, part, decoded, length) {
    const { buffers, tiltMap, gainCorrMap } = decoded;
    const panners = new Map();
    const fixedTones = new Map();
    for (const n of part.notes) {
      const synth = n.synth ?? (!n.url && window.__musicSynth?.isSynthInstrument(part.instrument) ? part.instrument : null);
      if (synth) {
        const src = ctx.createBufferSource();
        src.buffer = window.__musicSynth.renderNoteBuffer(ctx, { ...n, instrument: synth, sound: part.sound, partBus: true });
        const pan = ctx.createStereoPanner();
        pan.pan.value = Math.max(-1, Math.min(1, n.pan ?? 0));
        const g = ctx.createGain(); g.gain.value = 10 ** ((n.gainDb ?? 0) / 20);
        src.connect(g).connect(pan).connect(output); src.start(n.t);
        continue;
      }
      const buf = buffers.get(n.url);
      if (!buf) continue;
      const gCorr = gainCorrMap.get(n.url) ?? 0;
      const peak = Math.pow(10, (n.gainDb + gCorr) / 20);
      const release = Math.max(0.025, n.release);
      const bufOffset = Math.min(Math.max(0, buf.duration - 0.06), n.offset ?? 0);
      const usable = Math.max(0.05, (buf.duration - bufOffset) / n.rate - 0.04);
      const takes = [];
      if (part.sustained && n.dur > usable - 0.4 && usable > 0.7) {
        const fade = Math.min(0.55, usable * 0.35);
        for (let t = n.t; t < n.t + n.dur; t += usable - fade) takes.push([t, Math.min(n.t + n.dur, t + usable - fade) - t, t > n.t ? fade : n.attack]);
      } else takes.push([n.t, Math.min(n.dur, usable), n.attack]);
      takes.forEach(([t0, d, attack], k) => {
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const start = Math.max(0, t0);
        const dur = Math.max(0.015, d);
        const end = start + dur;
        const last = k === takes.length - 1;
        if (k === 0 && n.glideFromPitch != null && n.key != null) {
          src.playbackRate.setValueAtTime(n.rate * 2 ** ((n.glideFromPitch - n.key) / 12), start);
          src.playbackRate.exponentialRampToValueAtTime(n.rate, start + Math.min(dur, n.glideSec ?? .08));
        } else if (k === 0 && n.fromRate && Math.abs(n.fromRate - n.rate) > 1e-4) {
          const leapSt = Math.abs(Math.log2(n.rate / n.fromRate) * 12);
          if (part.soloist && dur >= 0.68 && leapSt >= 5 && leapSt <= 12) {
            // Subtle fingered cantabile grace inflection (<=0.35 st over 26 ms) only on slow expressive leaps; agile lines use clean fingered legato without theremin scoops.
            const sign = n.rate > n.fromRate ? 1 : -1;
            const startRate = n.rate * Math.pow(2, (-sign * Math.min(0.35, leapSt * 0.05)) / 12);
            src.playbackRate.setValueAtTime(startRate, start);
            src.playbackRate.exponentialRampToValueAtTime(n.rate, start + 0.026);
          } else if (leapSt <= 2.2) {
            src.playbackRate.setValueAtTime(n.fromRate, start);
            src.playbackRate.exponentialRampToValueAtTime(n.rate, start + Math.min(0.018, dur * 0.3));
          } else {
            src.playbackRate.value = n.rate;
          }
        } else {
          src.playbackRate.value = n.rate;
        }
        const stopAt = Math.min(length, end + (last ? release : 0.55) * 2.6 + 0.02);
        src.start(start, k === 0 ? bufOffset : Math.min(buf.duration - 0.06, bufOffset + 0.04));
        src.stop(stopAt);
        const baseDetune = n.detuneCents ?? 0;
        if (baseDetune) src.detune.setValueAtTime(baseDetune, start);
        const vib = part.sound?.vibrato === undefined ? (!part.recordedVib && part.soloist ? n.vibCents ?? 0 : 0) : 32 * part.sound.vibrato;
        if (vib > 0 && dur >= 0.34 && last) {
          const velNorm = Math.max(0.2, Math.min(1, (n.vel ?? 80) / 127));
          const lfo = ctx.createOscillator();
          const depth = ctx.createGain();
          lfo.frequency.value = 4.9 + velNorm * 0.55 + ((n.vibRate ?? 0.5) * 0.45);
          const cents = vib * (0.76 + 0.46 * velNorm);
          depth.gain.setValueAtTime(0, start);
          depth.gain.setValueAtTime(0, start + Math.min(0.17, dur * 0.32));
          depth.gain.linearRampToValueAtTime(cents, start + Math.min(0.42, dur * 0.72));
          depth.gain.linearRampToValueAtTime(cents * 0.45, stopAt);
          lfo.connect(depth).connect(src.detune);
          lfo.start(start);
          lfo.stop(stopAt);
        }
        const g = ctx.createGain();
        const effAtt = k === 0 && n.legato ? Math.min(n.rebow ? 0.024 : 0.036, dur * 0.42) : Math.max(0.002, Math.min(attack, dur * 0.35));
        // Continuous phrase-level CC11 expression arch + smooth duration weighting (zero hard switch at 0.24s).
        const exprW = part.sustained ? Math.min(1, Math.max(0, (dur - 0.1) / 0.22)) : 0;
        const rawE0 = n.exprStart ?? 0.92;
        const rawEP = n.exprPeak ?? (part.soloist ? 1.1 : 1.06);
        const rawE1 = n.exprEnd ?? (n.phraseEnd && last && part.sustained ? 0.8 : 0.95);
        const e0 = 1 + (rawE0 - 1) * exprW;
        const eP = 1 + (rawEP - 1) * exprW;
        const e1 = 1 + (rawE1 - 1) * exprW;
        const cc1Weight = (exprVal) => {
          if (!n.cc1Layer) return 1;
          const raw = Math.max(0.04, Math.min(0.96, (((n.vel ?? 76) - 36) / 72) * (0.78 + 0.26 * exprVal)));
          return n.cc1Layer === 'soft' ? Math.cos(raw * Math.PI * 0.5) : Math.sin(raw * Math.PI * 0.5);
        };
        const g0 = peak * e0 * cc1Weight(e0);
        const gP = peak * eP * cc1Weight(eP);
        const g1 = peak * e1 * cc1Weight(e1);
        g.gain.setValueAtTime(0, start);
        if (part.sustained && exprW > 0.02) {
          if (k === 0 && n.legato && n.rebow) {
            g.gain.linearRampToValueAtTime(g0 * 0.66, start + Math.min(0.012, effAtt * 0.5));
            g.gain.linearRampToValueAtTime(g0 * 1.03, start + effAtt);
          } else if (k === 0 && n.legato) {
            g.gain.linearRampToValueAtTime(g0 * 0.78, start + effAtt * 0.38);
            g.gain.linearRampToValueAtTime(g0, start + effAtt);
          } else if (k === 0 && (n.crisp || dur < 0.42)) {
            const snapT = Math.min(0.015, effAtt * 0.65);
            g.gain.linearRampToValueAtTime(g0 * 1.12, start + snapT);
            g.gain.linearRampToValueAtTime(g0, start + effAtt + 0.012);
          } else {
            g.gain.linearRampToValueAtTime(g0, start + effAtt);
          }
          const midT = start + Math.max(effAtt + 0.015, dur * 0.45);
          if (midT < end - 0.01) {
            g.gain.linearRampToValueAtTime(gP, midT);
            g.gain.linearRampToValueAtTime(g1, end);
          } else {
            g.gain.linearRampToValueAtTime(g1, end);
          }
        } else {
          g.gain.linearRampToValueAtTime(peak * cc1Weight(1), start + effAtt);
          g.gain.setValueAtTime(peak * cc1Weight(e1) * (n.phraseEnd && part.sustained ? 0.88 : 0.98), end);
        }
        const relTau = last
          ? (part.sustained && !n.phraseEnd && !n.crisp ? Math.min(release / 3, 0.028) : release / 3)
          : 0.18;
        g.gain.setTargetAtTime(0, end, relTau);
        let node = src.connect(g);
        if (n.articulation === 'tremolo') {
          const amp = ctx.createGain(), lfo = ctx.createOscillator(), depth = ctx.createGain();
          amp.gain.value = .72; depth.gain.value = .28; lfo.frequency.value = 9;
          lfo.connect(depth).connect(amp.gain); lfo.start(start); lfo.stop(stopAt); node = node.connect(amp);
        }
        const shift = n.key == null || n.zoneKey == null ? 0 : Math.max(-12, Math.min(12, n.key - n.zoneKey));
        if (Math.abs(shift) >= 2) {
          node = node.connect(bandFilter(ctx, 'peaking', 2900, .95, -.55 * shift));
          node = node.connect(bandFilter(ctx, 'peaking', 410, .8, .35 * shift));
        }
        const stShift = 12 * Math.log2(Math.max(0.25, Math.min(4, n.rate ?? 1)));
        const formantTiltDb = Math.abs(stShift) >= 0.8 ? Math.max(-3, Math.min(2.4, -stShift * 0.58)) : 0;
        const totalTilt = (tiltMap.get(n.url) ?? 0) + formantTiltDb;
        // Continuous velocity-to-brightness filter across ALL velocities (1..127, zero threshold cliff at vel=112!).
        if (!part.unpitched && n.vel !== undefined) {
          const vNorm = Math.max(0, Math.min(1, (n.vel - 24) / 96));
          const baseCut = part.sustained
            ? 3300 * Math.pow(19200 / 3300, vNorm)
            : 4400 * Math.pow(19500 / 4400, vNorm);
          const isBowed = part.bowed ?? window.__musicDsp.isBowed(part.instrument);
          const isWarmReedOrBrass = part.instrument === 'oboe' || part.instrument === 'clarinet' || part.instrument === 'horn' || part.instrument === 'bassoon';
          // Key-tracked + pitch-shift Coles-4038 silk ribbon ceiling keeps solo violin E-string, bowed strings, choir vowels, and high reeds velvety while piano/harp sparkle freely.
          const isSoloViolin = part.instrument === 'violin';
          const maxCeil = isSoloViolin
            ? (n.layerGroup === 'desk'
              ? 3600
              : Math.max(5800, 10600 * Math.pow(0.5, Math.max(0, (n.key ?? 69) - 70) / 16) / Math.pow(Math.max(1, n.rate ?? 1), 0.75)))
            : isBowed
              ? Math.max(7000, 13200 * Math.pow(0.5, Math.max(0, (n.key ?? 69) - 72) / 18) / Math.pow(Math.max(1, n.rate ?? 1), 0.75))
              : part.instrument === 'choir'
                ? Math.max(6200, 10200 / Math.pow(Math.max(1, n.rate ?? 1), 1.15))
                : isWarmReedOrBrass
                  ? Math.max(5800, 11800 / Math.pow(Math.max(1, n.rate ?? 1), 0.7))
                  : 19800;
          // Equal, fixed filters on voices with the same downstream routing are linear.
          const useExprFilter = part.sustained && exprW > 0.02;
          const fixed = !useExprFilter && !(part.soloist && buf.numberOfChannels >= 2);
          if (useExprFilter || maxCeil < 17500) {
            const cutoff = Math.min(maxCeil, baseCut);
            const key = fixed ? `${buf.numberOfChannels}:${n.pan}:${cutoff}:${totalTilt}` : null;
            const reused = key && fixedTones.get(key);
            if (reused) {
              node.connect(reused);
              return;
            }
            const tone = ctx.createBiquadFilter();
            if (key) fixedTones.set(key, tone);
            tone.type = 'lowpass';
            tone.Q.value = isSoloViolin ? 0.50 : isBowed ? 0.54 : 0.52;
            if (useExprFilter) {
              const bowSoft = isBowed && (!n.legato || n.rebow) ? 0.72 : 0.86;
              const c0 = Math.max(1650, Math.min(maxCeil, baseCut * (bowSoft + 0.16 * e0)));
              const cP = Math.max(1950, Math.min(maxCeil, baseCut * (part.soloist ? (0.86 + 0.20 * eP) : (0.9 + 0.18 * eP))));
              const c1 = Math.max(1650, Math.min(maxCeil, baseCut * (0.83 + 0.16 * e1)));
              tone.frequency.setValueAtTime(c0, start);
              tone.frequency.exponentialRampToValueAtTime(cP, start + dur * 0.46);
              tone.frequency.exponentialRampToValueAtTime(c1, end);
            } else {
              tone.frequency.value = Math.min(maxCeil, baseCut);
            }
            node = node.connect(tone);
          }
        }
        // Runtime per-zone homogenizer tilt shelf aligns outlier pitches smoothly toward the instrument's median brightness.
        if (Math.abs(totalTilt) >= 0.35) {
          const hs = ctx.createBiquadFilter();
          hs.type = 'highshelf';
          hs.frequency.value = 1850;
          hs.gain.value = totalTilt;
          node = node.connect(hs);
        }
        if (part.soloist && buf.numberOfChannels >= 2) {
          const split = ctx.createChannelSplitter(2);
          const merge = ctx.createChannelMerger(2);
          const mLL = ctx.createGain(); mLL.gain.value = 0.78;
          const mRL = ctx.createGain(); mRL.gain.value = 0.22;
          const mLR = ctx.createGain(); mLR.gain.value = 0.22;
          const mRR = ctx.createGain(); mRR.gain.value = 0.78;
          node.connect(split);
          split.connect(mLL, 0); split.connect(mRL, 1);
          split.connect(mLR, 0); split.connect(mRR, 1);
          mLL.connect(merge, 0, 0); mRL.connect(merge, 0, 0);
          mLR.connect(merge, 0, 1); mRR.connect(merge, 0, 1);
          node = merge;
        }
        const pan = Math.max(-1, Math.min(1, n.pan));
        // StereoPanner folds inputs to a common layout. Share only equal channel layouts.
        const panKey = `${buf.numberOfChannels}:${pan}`;
        let p = panners.get(panKey);
        if (!p) {
          p = ctx.createStereoPanner();
          p.pan.value = pan;
          p.connect(output);
          panners.set(panKey, p);
        }
        node.connect(p);
      });
    }
  }

  function tuneEnvelope(job, length) {
    const step = 0.01;
    const n = Math.max(2, Math.ceil(length / step) + 1);
    const active = new Uint8Array(n);
    for (const [a, b] of job.tuneNotes ?? []) {
      const i0 = Math.max(0, Math.floor((a - 0.03) / step));
      const i1 = Math.min(n - 1, Math.ceil((b + 0.34) / step));
      for (let i = i0; i <= i1; i++) active[i] = 1;
    }
    const envArr = new Float32Array(n);
    const atk = 1 - Math.exp(-step / 0.045);
    const rel = 1 - Math.exp(-step / 0.52);
    let env = 0;
    for (let i = 0; i < n; i++) {
      const target = active[i];
      env += (target - env) * (target > env ? atk : rel);
      envArr[i] = env;
    }
    return envArr;
  }

  function duckCurve(envArr, depthDb, baseGain) {
    const curve = new Float32Array(envArr.length);
    const floor = Math.pow(10, -depthDb / 20);
    for (let i = 0; i < envArr.length; i++) {
      curve[i] = baseGain * (1 - envArr[i] * (1 - floor));
    }
    return curve;
  }

  function carveCurve(envArr, carveDb) {
    const curve = new Float32Array(envArr.length);
    for (let i = 0; i < envArr.length; i++) {
      curve[i] = -carveDb * (0.22 + 0.78 * envArr[i]);
    }
    return curve;
  }

  function bandFilter(ctx, type, freq, q, db = 0) {
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q; f.gain.value = db; return f;
  }
  function ramp(param, base, points, convert = x => x, exponential = false) {
    param.setValueAtTime(convert(base), 0);
    for (const [t, val] of points ?? []) {
      if (t <= 0) param.setValueAtTime(convert(val), 0);
      else if (exponential) param.exponentialRampToValueAtTime(convert(val), t);
      else param.linearRampToValueAtTime(convert(val), t);
    }
  }
  function widthBus(ctx, input, width) {
    if (width === undefined || width === 1) return input;
    const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
    input.connect(split);
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {
      const g = ctx.createGain(); g.gain.value = (1 + (i === j ? width : -width)) / 2;
      split.connect(g, i); g.connect(merge, 0, j);
    }
    return merge;
  }
  function echoes(ctx, input, delay, job) {
    const d = typeof delay === 'number' ? { mix: delay } : delay;
    const out = ctx.createGain(), split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
    const wet = ctx.createGain(); wet.gain.value = d.mix ?? .28;
    input.connect(out); input.connect(split); merge.connect(wet).connect(out);
    const lines = [ctx.createDelay(4), ctx.createDelay(4)];
    const beat = { '1/16': .25, '1/8': .5, '1/8d': .75, '1/4': 1 }[d.time ?? '1/8'];
    for (let i = 0; i < 2; i++) {
      const line = lines[i];
      if (beat) for (const [at, bpm] of job.tempos ?? [[0, job.tempo ?? 120]]) line.delayTime.setValueAtTime(beat * 60 / bpm, at);
      else line.delayTime.value = d.time;
      if (d.pingPong) {
        if (!i) { const mono = ctx.createGain(); mono.channelCount = 1; mono.channelCountMode = 'explicit'; input.connect(mono).connect(line); }
      } else split.connect(line, i);
      const repeat = line.connect(bandFilter(ctx, 'highpass', 240, .707)).connect(bandFilter(ctx, 'lowpass', 4200, .707));
      repeat.connect(merge, 0, i);
      const feedback = ctx.createGain(); feedback.gain.value = d.feedback ?? .36;
      repeat.connect(feedback).connect(lines[d.pingPong ? 1 - i : i]);
    }
    return out;
  }
  function chorusBus(ctx, input, amount, length) {
    const out = ctx.createGain(), merge = ctx.createChannelMerger(2), split = ctx.createChannelSplitter(2);
    input.connect(out); input.connect(split); merge.connect(out);
    for (let ch = 0; ch < 2; ch++) {
      const delay = ctx.createDelay(.05), osc = ctx.createOscillator(), depth = ctx.createGain(), wet = ctx.createGain();
      delay.delayTime.value = .014 + ch * .005; osc.frequency.value = .32 + ch * .09;
      depth.gain.value = .003; wet.gain.value = .55 * amount;
      osc.connect(depth).connect(delay.delayTime); osc.start(); osc.stop(length);
      split.connect(delay, ch); delay.connect(wet); wet.connect(merge, 0, ch);
    }
    return out;
  }
  function consoleBus(ctx, input, part, job, length, hits) {
    const s = part.sound ?? {}, fx = part.fx ?? {}, a = part.automate ?? {};
    let node = input;
    if (s.warmth) node = node.connect(bandFilter(ctx, 'peaking', 220, .8, 6 * s.warmth));
    if (s.brightness) node = node.connect(bandFilter(ctx, 'highshelf', 2400, .7, 6 * s.brightness));
    const nativeDrive = ['electric guitar', 'lead guitar', 'electric bass', 'sub bass'].includes(part.instrument);
    if ((s.drive && !nativeDrive) || a.drive) {
      const pre = ctx.createGain(), shaper = ctx.createWaveShaper(), post = ctx.createGain();
      ramp(pre.gain, nativeDrive ? 0 : (s.drive ?? 0), a.drive, v => .25 * (1 + v * 2.8));
      shaper.curve = Float32Array.from({ length: 4097 }, (_, i) => Math.tanh((i / 2048 - 1) * 3.4));
      shaper.oversample = '2x';
      post.gain.value = .88;
      node = node.connect(pre).connect(shaper).connect(bandFilter(ctx, 'lowpass', 7200, .707)).connect(post);
    }
    if (s.cutoff || s.resonance || a.cutoff) {
      const f = bandFilter(ctx, 'lowpass', 18000, 20 * Math.log10(.7 + 8.3 * (s.resonance ?? 0)));
      ramp(f.frequency, s.cutoff ?? 18000, a.cutoff, x => x, true); node = node.connect(f);
    }
    if (fx.chorus) node = chorusBus(ctx, node, fx.chorus, length);
    if (fx.delay) node = echoes(ctx, node, fx.delay, job);
    node = widthBus(ctx, node, s.width);
    if (a.pan || s.pan !== undefined) {
      const p = ctx.createStereoPanner(); ramp(p.pan, s.pan ?? 0, a.pan); node = node.connect(p);
    }
    if (fx.sidechain && hits.length) {
      const duck = ctx.createGain(), frames = Math.ceil(length * 500) + 1, env = new Float32Array(frames);
      for (const hit of hits) for (let i = Math.ceil(hit * 500); i < Math.min(frames, (hit + .192) * 500); i++) {
        const t = i / 500 - hit;
        env[i] = Math.max(env[i], t < .012 ? t / .012 : ((.192 - t) / .18) ** 2);
      }
      duck.gain.setValueCurveAtTime(env.map(x => 10 ** (-8.5 * fx.sidechain * x / 20)), 0, (frames - 1) / 500);
      node = node.connect(duck);
    }
    return node;
  }
  // A static convolution cannot transpose its input. Two crossfaded delay taps
  // read the wet field at double speed without a reset discontinuity.
  function shimmerBloom(ctx, input, dest) {
    const grain = .08, frames = Math.round(grain * SR);
    const halo = bandFilter(ctx, 'lowpass', 5800, .65), level = ctx.createGain();
    level.gain.value = 10 ** (-11 / 20); halo.connect(level).connect(dest);
    for (const offset of [0, .5]) {
      const d = ctx.createDelay(.1), w = ctx.createGain(); w.gain.value = 0;
      input.connect(d).connect(w).connect(halo);
      for (const [param, shape] of [[d.delayTime, p => grain * (1 - p)], [w.gain, p => .5 - .5 * Math.cos(2 * Math.PI * p)]]) {
        const src = ctx.createBufferSource(), buf = ctx.createBuffer(1, frames, SR);
        const data = buf.getChannelData(0);
        for (let i = 0; i < frames; i++) data[i] = shape((i / frames + offset) % 1);
        src.buffer = buf; src.loop = true; src.connect(param); src.start();
      }
    }
  }
  async function mix(parts, stems, length, job, decoded) {
    const ctx = new OfflineAudioContext(2, Math.ceil(length * SR), SR);
    const bus = ctx.createGain();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 8;
    comp.ratio.value = 1.45;
    comp.attack.value = 0.025;
    comp.release.value = 0.25;
    const envArr = tuneEnvelope(job, length);
    const { erL, erR, tailL, tailR } = roomIR(job.room);
    const stereoBuffer = (l, r) => {
      const buf = ctx.createBuffer(2, l.length, SR);
      buf.copyToChannel(l, 0); buf.copyToChannel(r, 1);
      return buf;
    };
    const erConv = ctx.createConvolver();
    erConv.normalize = true;
    erConv.buffer = stereoBuffer(erL, erR);
    const erGain = ctx.createGain();
    const erBase = { dry: 0.14, studio: 0.24, salon: 0.32, chamber: 0.31, hall: 0.3, church: 0.28, cathedral: 0.28 }[job.room] ?? 0.28;
    erGain.gain.value = erBase * (job.master?.reverbMix ?? 1);
    erConv.connect(erGain).connect(bus);

    const tailConv = ctx.createConvolver();
    tailConv.normalize = true;
    tailConv.buffer = stereoBuffer(tailL, tailR);
    const wetDeGlare = ctx.createBiquadFilter();
    wetDeGlare.type = 'peaking';
    wetDeGlare.frequency.value = 2850;
    wetDeGlare.Q.value = 1.05;
    wetDeGlare.gain.value = -2.0;
    const wetWarm = ctx.createBiquadFilter();
    wetWarm.type = 'lowpass';
    wetWarm.frequency.value = 9600;
    wetWarm.Q.value = 0.55;
    const wet = ctx.createGain();
    const wetBase = ({ dry: 0.08, studio: 0.22, salon: 0.36, chamber: 0.35, hall: 0.44, church: 0.54, plate: .38, shimmer: .5, cathedral: 0.54 }[job.room] ?? 0.35) * (job.master?.reverbMix ?? 1);
    if ((job.tuneNotes?.length ?? 0) > 0 && wetBase >= 0.25) {
      wet.gain.setValueCurveAtTime(duckCurve(envArr, 1.4, wetBase), 0, length);
    } else {
      wet.gain.value = wetBase;
    }
    tailConv.connect(wetDeGlare).connect(wetWarm).connect(wet).connect(bus);
    if (job.room === 'shimmer') shimmerBloom(ctx, wet, bus);

    const mLow = ctx.createBiquadFilter();
    mLow.type = 'lowshelf';
    mLow.frequency.value = 108;
    mLow.gain.value = 1.4;
    const mBox = ctx.createBiquadFilter();
    mBox.type = 'peaking';
    mBox.frequency.value = 295;
    mBox.Q.value = 0.85;
    mBox.gain.value = -1.1;
    const mSilk = ctx.createBiquadFilter();
    mSilk.type = 'peaking';
    mSilk.frequency.value = 2850;
    mSilk.Q.value = 0.92;
    mSilk.gain.value = -1.3;
    const mAir = ctx.createBiquadFilter();
    mAir.type = 'highshelf';
    mAir.frequency.value = 7200;
    mAir.gain.value = 3.5;
    const busGlue = ctx.createDynamicsCompressor();
    busGlue.threshold.value = -12;
    busGlue.knee.value = 16;
    busGlue.ratio.value = 1.7;
    busGlue.attack.value = 0.022;
    busGlue.release.value = 0.16;
    const warmGlue = ctx.createWaveShaper();
    const curve = new Float32Array(2049);
    const drive = 1.35 + 2.5 * (job.master?.saturation ?? 0);
    for (let i = 0; i < curve.length; i++) {
      const x = (i / 1024) - 1;
      curve[i] = Math.tanh(drive * x) / drive;
    }
    warmGlue.curve = curve;
    warmGlue.oversample = '2x';
    widthBus(ctx, bus, job.master?.stereoWidth).connect(mLow).connect(mBox).connect(mSilk).connect(mAir).connect(busGlue).connect(warmGlue).connect(comp).connect(ctx.destination);

    const hits = [...new Set(parts.filter(p => ['kick', 'bass drum', 'taiko', 'braam'].includes(p.instrument)).flatMap(p => p.notes.map(n => n.t)))];
    parts.forEach((part, i) => {
      const g = ctx.createGain();
      const level = part.automate?.gainDb ? 1 : Math.pow(10, part.levelDb / 20);
      if (part.duck) g.gain.setValueCurveAtTime(duckCurve(envArr, part.duck, level), 0, length);
      else g.gain.value = level;
      if (stems.length) {
        const src = ctx.createBufferSource();
        src.buffer = stems[i].buf;
        src.connect(g);
        src.start(stems[i].start);
      } else {
        connectNotes(ctx, g, part, decoded, length);
      }
      let node = consoleBus(ctx, g, part, job, length, hits);
      if (part.automate?.gainDb) {
        const fader = ctx.createGain();
        ramp(fader.gain, part.levelDb, part.automate.gainDb, db => 10 ** (db / 20)); node = node.connect(fader);
      }
      if (Array.isArray(part.eq)) {
        for (const band of part.eq) {
          const bf = ctx.createBiquadFilter();
          bf.type = band.type;
          bf.frequency.value = band.freq;
          if (band.q !== undefined) bf.Q.value = band.q;
          if (band.gain !== undefined) bf.gain.value = band.gain;
          node = node.connect(bf);
        }
      }
      const isBowedPart = part.instrument === 'violin' || part.instrument === 'cello' || part.instrument === 'strings' || part.instrument === 'spiccato';
      if (part.role === 'tune') {
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = 90;
        hp.Q.value = 0.707;
        const body = ctx.createBiquadFilter();
        body.type = 'peaking';
        body.frequency.value = 345;
        body.Q.value = 0.78;
        body.gain.value = isBowedPart ? 1.4 : 1.2;
        const focus = ctx.createBiquadFilter();
        focus.type = 'peaking';
        focus.frequency.value = isBowedPart ? 1460 : 1760;
        focus.Q.value = 0.92;
        focus.gain.value = 1.2;
        const silk = ctx.createBiquadFilter();
        silk.type = 'peaking';
        silk.frequency.value = 3250;
        silk.Q.value = 1.0;
        silk.gain.value = isBowedPart ? -2.2 : -1.0;
        node = node.connect(hp).connect(body).connect(focus).connect(silk);
        // Never add condenser 9.6 kHz high-shelf hiss back onto ribbon-voiced bowed strings.
        if (!isBowedPart) {
          const sheen = ctx.createBiquadFilter();
          sheen.type = 'highshelf';
          sheen.frequency.value = 9600;
          sheen.gain.value = 1.4;
          node = node.connect(sheen);
        }
      }
      // Optical LA-2A style soloist leveller keeps melody & counter-melody silky smooth across register/dynamic transitions.
      if (part.role === 'tune' || part.role === 'counter') {
        const opto = ctx.createDynamicsCompressor();
        opto.threshold.value = -18;
        opto.knee.value = 16;
        opto.ratio.value = 1.75;
        opto.attack.value = 0.032;
        opto.release.value = 0.28;
        node = node.connect(opto);
      }
      if (part.carve) {
        const f = ctx.createBiquadFilter();
        f.type = 'peaking';
        f.frequency.value = 2350;
        f.Q.value = 0.88;
        if ((job.tuneNotes?.length ?? 0) > 0) {
          f.gain.setValueCurveAtTime(carveCurve(envArr, part.carve), 0, length);
        } else {
          f.gain.value = -part.carve * 0.35;
        }
        node = node.connect(f);
      }
      if (part.lowpass) {
        const f = ctx.createBiquadFilter();
        f.type = 'lowpass';
        f.frequency.value = part.lowpass;
        f.Q.value = 0.6;
        node = node.connect(f);
      }
      node.connect(bus);
      const plane = part.depth ?? (part.role === 'tune' || part.role === 'counter' ? 'front' : 'mid');
      const erLevel = plane === 'front' ? (isBowedPart ? 0.60 : 0.52) : plane === 'back' ? 0.24 : 0.36;
      const erDelaySec = plane === 'front' ? 0.004 : plane === 'back' ? 0.018 : 0.009;
      const tailMul = plane === 'front' ? (isBowedPart ? 0.86 : 0.72) : plane === 'back' ? 1.18 : 0.94;
      const tailDelaySec = plane === 'front' ? 0.014 : plane === 'back' ? 0.032 : 0.022;
      const erSend = ctx.createGain();
      const send = part.fx?.reverbSend ?? part.fx?.send ?? part.send ?? 0;
      ramp(erSend.gain, send, part.automate?.reverbSend, v => Math.min(1, v * 1.15) * erLevel);
      if (erDelaySec > 0) {
        const erD = ctx.createDelay(0.05);
        erD.delayTime.value = erDelaySec;
        node.connect(erD).connect(erSend).connect(erConv);
      } else {
        node.connect(erSend).connect(erConv);
      }
      const tailSend = ctx.createGain();
      ramp(tailSend.gain, send, part.automate?.reverbSend, v => v * tailMul);
      const tailD = ctx.createDelay(0.06);
      tailD.delayTime.value = tailDelaySec;
      node.connect(tailD).connect(tailSend).connect(tailConv);
    });
    return ctx.startRendering();
  }

  // Bound graph lifetime to a short phrase. Chromium otherwise visits thousands
  // of scheduled (often silent) nodes every render quantum for the entire cue.
  // Group by onset only: never split a note or restart a sustained envelope.
  async function renderStem(part, decoded, length) {
    const frames = Math.ceil(length * SR), groups = new Map();
    for (const n of part.notes) {
      const offset = Math.floor(n.t / 4) * 4;
      if (offset >= length) continue;
      let g = groups.get(offset);
      if (!g) { g = { notes: [], end: 0 }; groups.set(offset, g); }
      g.notes.push({ ...n, t: n.t - offset });
      g.end = Math.max(g.end, n.t - offset + n.dur + Math.max(0.55, n.release ?? 1, part.sound?.release ?? 0) * 2.6 + 0.05);
    }
    // Leave a metering window of silence at both edges; align the buffer
    // origin to the 200 ms grid so stem comparisons keep their absolute time.
    const first = groups.size ? Math.min(...groups.keys()) : 0;
    const startHop = Math.max(0, first * 5 - 2), origin = startHop * (SR / 5);
    let endFrame = origin + 1;
    for (const [offset, g] of groups) endFrame = Math.max(endFrame, Math.ceil((offset + g.end + 0.4) * SR));
    const stem = new AudioBuffer({ length: Math.min(frames, endFrame) - origin, numberOfChannels: 2, sampleRate: SR });
    const L = stem.getChannelData(0), R = stem.getChannelData(1);
    for (const [offset, g] of groups) {
      const pos = offset * SR - origin, count = Math.min(stem.length - pos, Math.ceil(g.end * SR));
      const ctx = new OfflineAudioContext(2, count, SR);
      connectNotes(ctx, ctx.destination, { ...part, notes: g.notes }, decoded, count / SR);
      const buf = await ctx.startRendering(), l = buf.getChannelData(0), r = buf.getChannelData(1);
      for (let i = 0; i < count; i++) { L[pos+i] += l[i]; R[pos+i] += r[i]; }
    }
    return { buf: stem, start: origin / SR, startHop };
  }

  const pct = (xs, p) => {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))];
  };

  window.__music = async (job) => {
    const t0 = performance.now();
    const decoded = await decodeAndHomogenize(job.parts, job.base || '');
    const tailSec = job.loop ? Math.min(3.5, Math.max(1.5, job.length * 0.5)) : 0;
    const renderLen = job.length + tailSec;
    // Separate stems are needed only to compare the melody with another audible role; render them in parallel.
    const compare = job.parts.some(p => p.role === 'tune') && job.parts.some(p => p.role !== 'tune' && p.role !== 'hits');
    const stems = compare
      ? await Promise.all(job.parts.map(part => renderStem(part, decoded, renderLen)))
      : [];
    const mixing = mix(job.parts, stems, renderLen, job, decoded);

    const band = biquad('bandpass', 2000, 0.7);
    const faderEnv = tuneEnvelope(job, job.length);
    const fader = (p) => {
      if (!p.duck) return () => p.levelDb;
      const c = duckCurve(faderEnv, p.duck, 1);
      return (w) => p.levelDb + 20 * Math.log10(c[Math.min(c.length - 1, Math.round((w * 0.2 + 0.2) * 100))]);
    };
    const faders = job.parts.map(fader);
    const numWindows = Math.max(0, Math.floor(Math.ceil(renderLen * SR) / (SR / 5)) - 1);
    const meters = stems.map(({ buf, startHop }) => {
      const levels = stemLevels(buf, band, 0.4, 0.2);
      const align = row => {
        const padded = new Array(numWindows).fill(-120);
        for (let i = 0; i < row.length; i++) padded[startHop + i] = row[i];
        return padded;
      };
      return { full: align(levels.full), band: align(levels.band) };
    });
    const bandLevels = meters.map(({ band }, i) => band.map((d, w) => d + faders[i](w) - (job.parts[i].carve ?? 0) * 0.6));
    const fullLevels = meters.map(({ full }, i) => full.map((d, w) => d + faders[i](w)));
    const tuneIdx = job.parts.findIndex((p) => p.role === 'tune');
    const front = [];
    const apart = [];
    if (compare) {
      const tune = bandLevels[tuneIdx];
      const heard = tune.map((_, w) => {
        const t = w * 0.2 + 0.2;
        return (job.tuneSpans ?? []).some(([a, b]) => t >= a && t <= b);
      });
      const tuneHeld = fullLevels[tuneIdx].filter((_, w) => heard[w]);
      const tuneFull = pct(tuneHeld.length ? tuneHeld : fullLevels[tuneIdx], 0.5);
      job.parts.forEach((p, i) => {
        if (i === tuneIdx || p.role === 'tune' || p.role === 'hits') return;
        const own = Math.max(...bandLevels[i]);
        const ownFull = Math.max(...fullLevels[i]);
        const margins = [];
        const overall = [];
        tune.forEach((d, w) => {
          if (heard[w] && bandLevels[i][w] > own - 25) margins.push(d - bandLevels[i][w]);
          if (heard[w] && fullLevels[i][w] > ownFull - 25) overall.push(fullLevels[tuneIdx][w] - fullLevels[i][w]);
        });
        if (margins.length >= 10 && (!p.unpitched || pct(margins, 0.1) < 6)) front.push({ role: p.role, median: pct(margins, 0.5), worst: pct(margins, 0.1), over: margins.filter((m) => m < 0).length / margins.length, overall: pct(overall, 0.5) });
        else if (ownFull > -60) {
          const active = fullLevels[i].filter((v) => v > ownFull - 20);
          if (active.length) apart.push({ role: p.role, overall: tuneFull - pct(active, 0.5) });
        }
      });
    }

    const mixed = await mixing;
    const outSamples = Math.max(1, Math.round(job.length * SR));
    const rawL = mixed.getChannelData(0);
    const rawR = mixed.getChannelData(1);
    const L = rawL.subarray(0, outSamples), R = rawR.subarray(0, outSamples);
    const loopStartSample = job.loop && job.loopStartSec > 0 ? Math.min(outSamples - Math.floor(0.5 * SR), Math.max(0, Math.round(job.loopStartSec * SR))) : 0;
    if (job.loop) {
      const loopLen = Math.max(1, outSamples - loopStartSample);
      for (let i = outSamples; i < rawL.length; i++) {
        const w = loopStartSample + ((i - outSamples) % loopLen);
        const decay = 1 - (i - outSamples) / Math.max(1, rawL.length - outSamples);
        L[w] += rawL[i] * decay;
        R[w] += rawR[i] * decay;
      }
      const xfade = Math.min(Math.floor(0.006 * SR), Math.floor(loopLen / 8));
      for (let k = 0; k < xfade; k++) {
        const a = (k + 1) / xfade;
        const endIdx = outSamples - xfade + k;
        const refIdx = loopStartSample >= xfade ? loopStartSample - xfade + k : loopStartSample;
        L[endIdx] = L[endIdx] * (1 - a) + L[refIdx] * a;
        R[endIdx] = R[endIdx] * (1 - a) + R[refIdx] * a;
      }
    } else {
      const fade = Math.floor((job.fade ?? 0.8) * SR);
      for (let i = 0; i < fade && i < L.length; i++) {
        const g = i / fade;
        L[L.length - 1 - i] *= g;
        R[R.length - 1 - i] *= g;
      }
    }
    const energy = loudnessEnergy([L, R]);
    const before = integrated(energy);
    const gain = Math.pow(10, (job.lufs - before) / 20);
    for (let i = 0; i < L.length; i++) {
      L[i] *= gain;
      R[i] *= gain;
    }
    const ceiling = Math.pow(10, job.peak / 20);
    const { reduced: limited, peak } = limit([L, R], ceiling);
    const wav = wav24([L, R]);
    const upload = job.base ? fetch(job.out || `${job.base}/__wav`, { method: 'POST', body: wav }) : undefined;
    const finalEnergy = limited > 0 ? loudnessEnergy([L, R]) : energy.map(v => v * gain * gain);
    const after = integrated(finalEnergy);
    const peakDb = 20 * Math.log10(peak + 1e-12);
    const st = shortTerm(finalEnergy);
    const gated = st.filter((v) => v > after - 20);
    const range = gated.length ? pct(gated, 0.95) - pct(gated, 0.1) : 0;
    const analysis = analyzeMaster(L, R, Math.min(72, Math.max(16, Math.round(job.length * 1.5))));
    const seamJump = outSamples > 1 ? Math.max(Math.abs(L[loopStartSample] - L[outSamples - 1]), Math.abs(R[loopStartSample] - R[outSamples - 1])) : 0;
    const seamDb = 20 * Math.log10(seamJump + 1e-12);
    const res = await upload;
    if (res && !res.ok) throw new Error(`could not hand the render back: ${res.status}`);
    let wavBase64;
    if (!job.base) {
      const bytes = new Uint8Array(wav), chunks = [];
      for (let i = 0; i < bytes.length; i += 32768) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 32768)));
      wavBase64 = btoa(chunks.join(''));
    }
    return {
      ...(wavBase64 === undefined ? {} : { wavBase64 }),
      seconds: (performance.now() - t0) / 1000,
      lufs: after,
      truePeak: peakDb,
      range,
      limited,
      ...analysis,
      seamDb,
      front,
      apart,
      shortTerm: st.map((v, i) => [i * 0.5 + 1.5, Math.round(v * 10) / 10]),
      samples: decoded.buffers.size,
    };
  };
})();
