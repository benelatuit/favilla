(() => {
  'use strict';

  const turn = 2 * Math.PI;
  const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
  const mix = (a, b, p) => a + (b - a) * p;
  const vector = x => Array.isArray(x) ? x : [x];
  const lerp = (a, b, p) => Array.isArray(a) ? a.map((x, i) => mix(x, b[i], p)) : mix(a, b, p);
  const at = (t, a, b) => a === b ? Number(t >= b) : clamp((t - a) / (b - a));
  const smooth = p => p * p * (3 - 2 * p);
  function ease(x, kind = 'inout') {
    const p = clamp(x);
    switch (kind) {
      case 'in': return p * p;
      case 'out': return p * (2 - p);
      case 'expoOut': return p === 1 ? 1 : 1 - 2 ** (-10 * p);
      case 'backOut': return 1 + (p - 1) ** 2 * (2.70158 * (p - 1) + 1.70158);
      default: return smooth(p);
    }
  }

  // The homogeneous state transition for displacement from a constant target and velocity.
  // Starting at rest, 1 - A is also the exact response to a unit step.
  function transition(h, w, z) {
    let cos, sinOverW;
    if (z < 0.999) {
      const wd = w * Math.sqrt(1 - z * z), env = Math.exp(-z * w * h);
      cos = env * Math.cos(wd * h);
      sinOverW = env * Math.sin(wd * h) / wd;
    } else if (z > 1.001) {
      const wd = w * Math.sqrt(z * z - 1);
      const slow = Math.exp((-z * w + wd) * h), fast = Math.exp((-z * w - wd) * h);
      cos = (slow + fast) / 2;
      sinOverW = (slow - fast) / (2 * wd);
    } else {
      z = 1;
      cos = Math.exp(-w * h);
      sinOverW = h * cos;
    }
    return [cos + z * w * sinOverW, sinOverW, -w * w * sinOverW, cos - z * w * sinOverW];
  }

  // Last entry whose key is <= value; clamp before the first entry to index zero.
  function segment(list, value, key) {
    let lo = 0, hi = list.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (key(list[mid]) <= value) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  function arc(pts) {
    if (!pts.length) throw new RangeError('A path needs at least one point');
    const lengths = [0];
    for (let i = 1; i < pts.length; i++) {
      lengths.push(lengths[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    }
    const total = lengths[lengths.length - 1];
    function point(distance) {
      const i = segment(lengths, distance, x => x);
      if (i + 1 === pts.length) return pts[i].slice();
      return lerp(pts[i], pts[i + 1], (distance - lengths[i]) / (lengths[i + 1] - lengths[i]));
    }
    return { total, lengths, point };
  }
  function resamplePath(pts, samples = 64) {
    const path = arc(pts);
    if (!Number.isInteger(samples) || samples < 1) throw new RangeError('samples must be a positive integer');
    return Array.from({ length: samples }, (_, i) => path.point(i / Math.max(1, samples - 1) * path.total));
  }
  function morphPath(a, b, p, samples = 64) {
    const dst = resamplePath(b, samples);
    return resamplePath(a, samples).map((pt, i) => lerp(pt, dst[i], clamp(p)));
  }
  function trimPath(ctx, pts, startFrac, endFrac) {
    ctx.beginPath();
    if (!pts.length) return;
    const path = arc(pts), a = clamp(startFrac) * path.total, b = clamp(endFrac) * path.total;
    ctx.moveTo(...path.point(a));
    if (b <= a) return;
    pts.forEach((pt, i) => { if (path.lengths[i] > a && path.lengths[i] < b) ctx.lineTo(...pt); });
    ctx.lineTo(...path.point(b));
  }

  function eyeTrace(t, anchors) {
    if (!anchors.length) throw new RangeError('An eye trace needs an anchor');
    const last = anchors.length - 1;
    const i = Math.min(segment(anchors, t, k => k[0]), Math.max(0, last - 1));
    if (!last || t < anchors[0][0] || t > anchors[last][0]) {
      const [, x, y] = anchors[t < anchors[0][0] ? 0 : last];
      return { x, y, vx: 0, vy: 0, angle: 0 };
    }
    // Time-based cardinal tangents are shared across segments even at unevenly spaced anchors.
    function tangent(j, axis) {
      const l = anchors[Math.max(j - 1, 0)], r = anchors[Math.min(j + 1, last)];
      return (r[axis] - l[axis]) / (r[0] - l[0]);
    }
    const a = anchors[i], b = anchors[i + 1], h = b[0] - a[0], u = (t - a[0]) / h;
    function component(axis) {
      const delta = b[axis] - a[axis], m0 = h * tangent(i, axis), m1 = h * tangent(i + 1, axis);
      const c2 = 3 * delta - 2 * m0 - m1, c3 = m0 + m1 - 2 * delta;
      return [a[axis] + u * (m0 + u * (c2 + u * c3)), (m0 + u * (2 * c2 + 3 * u * c3)) / h];
    }
    const [x, vx] = component(1), [y, vy] = component(2);
    return { x, y, vx, vy, angle: Math.atan2(vy, vx) };
  }

  function beat(t, beatsOrBpm) {
    let index, phase;
    if (typeof beatsOrBpm === 'number') {
      const beats = Math.max(0, t * beatsOrBpm / 60);
      index = Math.floor(beats);
      phase = beats - index;
    } else {
      const times = Array.isArray(beatsOrBpm) ? beatsOrBpm : beatsOrBpm.bars.map(b => b.start);
      index = segment(times, t, x => x);
      const start = times[index] ?? 0, span = times[index + 1] - start || start - times[index - 1] || 1;
      phase = clamp((t - start) / span);
    }
    return { index, phase, pulse: Math.exp(-phase * 5) };
  }

  function MotionKit(defaults = {}) {
    function audio(t, track) {
      const tr = track || (typeof globalThis !== 'undefined' ? globalThis.__FAVILLA_AUDIO__ : null);
      if (!tr || !Array.isArray(tr.energy) || !tr.energy.length) return {
        available: false, duration: 0, bpm: 120, energy: 0, bass: 0, mid: 0, high: 0,
        onset: 0, isOnset: false, pulse: 0, beat: Math.max(0, t * 2), beatPhase: ((t * 2) % 1 + 1) % 1, sinceOnset: 999, nearestOnset: -1,
      };
      const fps = tr.fps || 24, frame = clamp((t - (tr.from || 0)) * fps, 0, tr.energy.length - 1);
      const i = Math.floor(frame), band = a => mix(a?.[i] || 0, a?.[i + 1] ?? a?.[i] ?? 0, frame - i) / 1000;
      const bpm = tr.bpm || 120, beat = Math.max(0, (t - (tr.beatOffset || 0)) / (60 / bpm));
      const beatPhase = ((beat % 1) + 1) % 1, hits = tr.onsets || [];
      const k = hits.length ? segment(hits, t + 0.02, hit => hit.t) : 0;
      const prev = hits[k]?.t <= t + 0.02 ? hits[k] : null;
      const next = hits[prev ? k + 1 : k];
      const nearest = !prev || (next && Math.abs(t - next.t) < Math.abs(t - prev.t)) ? next : prev;
      const sinceOnset = prev ? Math.max(0, t - prev.t) : 999;
      return { available: true, duration: tr.duration, bpm, energy: band(tr.energy), bass: band(tr.bass), mid: band(tr.mid), high: band(tr.high),
        beat, beatPhase, pulse: Math.exp(-beatPhase * 5.5), sinceOnset, nearestOnset: nearest?.t ?? -1,
        onset: prev && sinceOnset < 0.28 ? prev.strength * Math.exp(-sinceOnset * 14) : 0,
        isOnset: Boolean(prev && Math.abs(t - prev.t) <= 0.55 / fps) };
    }
    const checkpoints = new WeakMap();
    function spring(t, source, opts = {}) {
      const { freq = 3.2, delay = 0, anticipate = 0, t0 = 0, dt = 1 / 120 } = opts;
      const z = clamp(opts.zeta ?? 0.56, 0.08, 2), w = turn * freq, te = t - delay;
      if (!(freq > 0 && Number.isFinite(w) && Number.isFinite(te))) throw new RangeError('Expected finite time and positive frequency');
      if (Array.isArray(source)) {
        if (!source.length) throw new RangeError('A spring needs a target');
        const first = source[0][1], x = vector(first).slice();
        const pre = Math.min(0.22, 0.35 / Math.max(1, freq));
        for (let k = 1; te > source[0][0] && k < source.length; k++) {
          const [ts, value] = source[k], tau = te - ts;
          if (tau <= -pre) break;
          const u = 1 + tau / pre;
          const gain = tau > 0 ? 1 - transition(tau, w, z)[0] : -anticipate * (1 - Math.cos(turn * u)) / 2;
          const a = vector(source[k - 1][1]), b = vector(value);
          for (let j = 0; j < x.length; j++) x[j] += gain * (b[j] - a[j]);
        }
        return Array.isArray(first) ? x : x[0];
      }

      if (!(dt > 0 && Number.isFinite(dt) && Number.isFinite(t0))) throw new RangeError('Expected finite t0 and positive dt');
      let variants = checkpoints.get(source);
      if (!variants) checkpoints.set(source, variants = new Map());
      const key = [freq, z, t0, dt].join(':');
      let grid = variants.get(key);
      if (!grid) {
        const first = source(t0), x = vector(first).slice();
        grid = { states: [{ x, v: x.map(() => 0) }], matrix: transition(dt, w, z), scalar: !Array.isArray(first) };
        variants.set(key, grid);
      }
      const step = Math.max(0, (te - t0) / dt), n = Math.floor(step);
      const block = Math.min(Math.floor(n / 30), grid.states.length - 1);
      let state = grid.states[block];
      const [a, b, c, d] = grid.matrix;
      // Hold each target sample over its grid interval. Never feed a fractional seek back into the grid.
      function advance(i) {
        const goal = vector(source(t0 + i * dt));
        const x = [], v = [];
        for (let j = 0; j < goal.length; j++) {
          const err = state.x[j] - goal[j];
          x.push(goal[j] + a * err + b * state.v[j]);
          v.push(c * err + d * state.v[j]);
        }
        return { x, v };
      }
      for (let i = block * 30; i < n; i++) {
        state = advance(i);
        if ((i + 1) % 30 === 0) grid.states.push(state);
      }
      const x = step === n ? state.x.slice() : lerp(state.x, advance(n).x, step - n);
      return grid.scalar ? x[0] : x;
    }
    function follow(t, source, index, opts = {}) {
      const { step = 0.045, freq = 3, freqDecay = 0.06, delay = 0, zeta = 0.5 } = opts;
      return spring(t, source, { ...opts, zeta, delay: delay + index * step, freq: Math.max(0.8, freq * (1 - index * freqDecay)) });
    }
    function relay(t, shots) {
      if (!shots.length) throw new RangeError('A relay needs a shot');
      const index = segment(shots, t, s => s.at), shot = shots[index], start = shot.at;
      const end = shots[index + 1]?.at ?? shot.end ?? defaults.duration ?? start + 1;
      const dur = Math.max(1e-6, end - start), p = clamp((t - start) / dur);
      const u = index === 0 && shot.holdStart && p < 0.2 ? p * (p / 0.2) * (2 - p / 0.2) : p;
      const liveP = 0.38 * u + 0.62 * smooth(u);
      function handoff(windowSec = 0.18) {
        if (shots.length === 1) return { incoming: 1, outgoing: 0 };
        // Crossfade the outgoing and incoming shots about the nearest interior edit.
        const cut = index && (index === shots.length - 1 || t - start < end - t) ? start : end;
        const half = Math.max(0, windowSec);
        const incoming = smooth(at(t, cut - half, cut + half));
        return { incoming, outgoing: 1 - incoming };
      }
      return { index, shot, start, end, dur, p, liveP, handoff };
    }
    function camera(ctx, w, h, state = {}) {
      const { t = 0, x = 0, y = 0, zoom = 1, roll = 0, handheld = 0, seed = defaults.seed ?? 1, impulses = [] } = state;
      let shakeX = 0, shakeY = 0, rotation = roll;
      for (const [i, hz] of [0.43, 0.97, 1.61].entries()) {
        const phase = turn * hz * t + seed * (i + 1) * 2.39996;
        shakeX += handheld * Math.sin(phase) / (2 ** (i + 1));
        shakeY += handheld * Math.cos(phase) / (2 ** (i + 1));
      }
      for (const { at, amp = 14, freq = 18, decay = 9, angle = 0.6 } of impulses) {
        const dt = t - at;
        if (dt < 0) continue;
        const kick = amp * Math.exp(-decay * dt) * Math.cos(freq * dt);
        shakeX += kick * Math.cos(angle);
        shakeY += kick * Math.sin(angle);
        rotation += kick * 0.0008;
      }
      function matrix(z) {
        const pf = 1 / Math.max(0.18, 1 + z), scale = 1 + (zoom - 1) * pf;
        const a = Math.cos(rotation * pf) * scale, b = Math.sin(rotation * pf) * scale;
        return [a, b, -b, a, (1 - a) * w / 2 + b * h / 2 + (shakeX - x) * pf,
          (1 - a) * h / 2 - b * w / 2 + (shakeY - y) * pf];
      }
      function project(px, py, z = 0) {
        const [a, b, c, d, e, f] = matrix(z);
        return { x: a * px + c * py + e, y: b * px + d * py + f };
      }
      function plane(z, drawFn, planeOpts) {
        ctx.save();
        try {
          ctx.transform(...matrix(z));
          if (planeOpts?.blur > 0) ctx.filter = `blur(${planeOpts.blur.toFixed(2)}px)`;
          drawFn(ctx);
        } finally { ctx.restore(); }
      }
      return { plane, project, shakeX, shakeY, zoom };
    }
    return { clamp, lerp, at, ease, spring, follow, relay, eyeTrace, resamplePath, morphPath, trimPath, camera, beat, audio };
  }

  globalThis.MotionKit = MotionKit;
  if (typeof window !== 'undefined') window.MotionKit = MotionKit;
})();
