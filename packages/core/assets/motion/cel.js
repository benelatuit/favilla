// @favilla/cel — Lightweight 2D Anime Cel, Tapered Bezier G-Pen & Multiplane 撮影 Compositing Kit.
// Pure deterministic 2D primitives so organic characters, birds, hair, drapery, and skies look
// genuinely hand-drawn without rough 3D primitive meshes.

const clamp = (v, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
export const stepTime = (t, fps = 12) => Math.floor(t * fps + 1e-7) / fps;

function mulberry32(seed = 17) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const toPath2D = (d) => (d instanceof Path2D ? d : new Path2D(d));

export function inside(ctx, clipShape, fn) {
  ctx.save();
  ctx.clip(toPath2D(clipShape));
  try {
    fn(ctx);
  } finally {
    ctx.restore();
  }
}

export function sampleBezier(input, segs = 28) {
  if (Array.isArray(input)) {
    if (input.length <= 1) return input.slice();
    if (input.length >= 10) return input;
    const out = [input[0]];
    for (let i = 1; i < input.length; i++) {
      for (let k = 1; k <= 12; k++) {
        out.push([lerp(input[i - 1][0], input[i][0], k / 12), lerp(input[i - 1][1], input[i][1], k / 12)]);
      }
    }
    return out;
  }
  const tokens = String(input).match(/[MmLlHhVvCcQqZz]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [];
  let i = 0, x = 0, y = 0, sx = 0, sy = 0, cmd = 'M';
  const out = [];
  const num = () => parseFloat(tokens[i++]);
  const lineSteps = (nx, ny, n = 8) => {
    for (let k = 1; k <= n; k++) out.push([lerp(x, nx, k / n), lerp(y, ny, k / n)]);
    x = nx; y = ny;
  };
  while (i < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[i])) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const up = cmd.toUpperCase();
    if (up === 'M') {
      x = num() + (rel ? x : 0);
      y = num() + (rel ? y : 0);
      sx = x; sy = y;
      out.push([x, y]);
      cmd = rel ? 'l' : 'L';
    } else if (up === 'L') {
      lineSteps(num() + (rel ? x : 0), num() + (rel ? y : 0));
    } else if (up === 'H') {
      lineSteps(num() + (rel ? x : 0), y);
    } else if (up === 'V') {
      lineSteps(x, num() + (rel ? y : 0));
    } else if (up === 'C') {
      const x1 = num() + (rel ? x : 0), y1 = num() + (rel ? y : 0);
      const x2 = num() + (rel ? x : 0), y2 = num() + (rel ? y : 0);
      const nx = num() + (rel ? x : 0), ny = num() + (rel ? y : 0);
      for (let k = 1; k <= segs; k++) {
        const s = k / segs, m = 1 - s;
        out.push([
          m * m * m * x + 3 * m * m * s * x1 + 3 * m * s * s * x2 + s * s * s * nx,
          m * m * m * y + 3 * m * m * s * y1 + 3 * m * s * s * y2 + s * s * s * ny,
        ]);
      }
      x = nx; y = ny;
    } else if (up === 'Q') {
      const x1 = num() + (rel ? x : 0), y1 = num() + (rel ? y : 0);
      const nx = num() + (rel ? x : 0), ny = num() + (rel ? y : 0);
      for (let k = 1; k <= segs; k++) {
        const s = k / segs, m = 1 - s;
        out.push([m * m * x + 2 * m * s * x1 + s * s * nx, m * m * y + 2 * m * s * y1 + s * s * ny]);
      }
      x = nx; y = ny;
    } else if (up === 'Z') {
      if (Math.hypot(sx - x, sy - y) > 1e-3) lineSteps(sx, sy);
    } else {
      break;
    }
  }
  return out;
}

export function frenetFrames(pts) {
  if (!pts.length) return [];
  const lengths = [0];
  for (let i = 1; i < pts.length; i++) {
    lengths.push(lengths[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const total = lengths[lengths.length - 1] || 1;
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
    return { x: p[0], y: p[1], tx: dx / len, ty: dy / len, nx: -dy / len, ny: dx / len, u: lengths[i] / total, total };
  });
}

export function ribbonPath(input, widthFn = 2, offsetFn = null, segs = 28) {
  const fr = Array.isArray(input) && input[0]?.nx !== undefined ? input : frenetFrames(sampleBezier(input, segs));
  const p = new Path2D();
  if (!fr.length) return p;
  const wf = typeof widthFn === 'function' ? widthFn : () => widthFn;
  const of = typeof offsetFn === 'function' ? offsetFn : () => offsetFn || 0;
  for (let i = 0; i < fr.length; i++) {
    const f = fr[i], o = of(f.u), hw = Math.max(0.05, wf(f.u) * 0.5);
    const x = f.x + f.nx * (o + hw), y = f.y + f.ny * (o + hw);
    if (i === 0) p.moveTo(x, y); else p.lineTo(x, y);
  }
  for (let i = fr.length - 1; i >= 0; i--) {
    const f = fr[i], o = of(f.u), hw = Math.max(0.05, wf(f.u) * 0.5);
    p.lineTo(f.x + f.nx * (o - hw), f.y + f.ny * (o - hw));
  }
  p.closePath();
  return p;
}

export function ink(ctx, input, width = 2, color = '#24182a', startTaper = 0.28, endTaper = 0.38, waveFn = null) {
  const s = Math.max(0.02, startTaper), e = Math.max(0.02, endTaper);
  const path = ribbonPath(input, (u) => width * Math.max(0.1, Math.min(1, u / s, (1 - u) / e)), waveFn);
  ctx.fillStyle = color;
  ctx.fill(path);
  return path;
}

export function limb(ctx, input, w0, w1, fillStyle, edgeColor = '#28182e', edgeWidth = 1.4, openStart = false, waveFn = null) {
  const fr = frenetFrames(sampleBezier(input, 24));
  if (!fr.length) return null;
  const of = typeof waveFn === 'function' ? waveFn : () => 0;
  const body = ribbonPath(fr, (u) => lerp(w0, w1, u), of);
  const a = fr[0], b = fr[fr.length - 1], oa = of(0), ob = of(1);
  if (!openStart) body.arc(a.x + a.nx * oa, a.y + a.ny * oa, Math.max(0.2, w0 * 0.5), 0, Math.PI * 2);
  body.arc(b.x + b.nx * ob, b.y + b.ny * ob, Math.max(0.2, w1 * 0.5), 0, Math.PI * 2);
  ctx.save();
  if (edgeColor && edgeWidth > 0) {
    ctx.strokeStyle = edgeColor;
    ctx.lineWidth = edgeWidth * 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke(body);
  }
  ctx.fillStyle = fillStyle;
  ctx.fill(body);
  ctx.restore();
  return body;
}

export function plume(ctx, input, width, opts = {}) {
  const {
    fill = '#2d2438', mid = null, tip = null,
    root = 0.56, peak = 0.22, sharp = 0.78,
    lineColor = 'rgba(24, 14, 34, 0.72)', lineWidth = 1.05,
    strands = 4, strandLight = 'rgba(255, 224, 190, 0.24)', strandDark = 'rgba(18, 10, 28, 0.34)',
    seed = 17, wave = null,
  } = opts;
  const fr = frenetFrames(sampleBezier(input, 30));
  if (!fr.length) return null;
  const wf = (u) => width * (u < peak ? root + (1 - root) * (u / Math.max(0.02, peak)) : Math.pow(Math.max(0, 1 - (u - peak) / Math.max(0.02, 1 - peak)), sharp));
  const path = ribbonPath(fr, wf, wave);
  const a = fr[0], b = fr[fr.length - 1];
  let style = fill;
  if (mid || tip) {
    const grad = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
    grad.addColorStop(0, fill);
    if (mid) grad.addColorStop(0.56, mid);
    grad.addColorStop(1, tip || mid || fill);
    style = grad;
  }
  ctx.fillStyle = style;
  ctx.fill(path);
  if (strands > 0) {
    const rnd = mulberry32(seed);
    inside(ctx, path, () => {
      for (let k = 0; k < strands; k++) {
        const bias = (k / Math.max(1, strands - 1) - 0.5) * 0.78 + (rnd() - 0.5) * 0.14;
        const sPath = ribbonPath(fr, (u) => (0.55 + rnd() * 0.55) * Math.sin(Math.PI * u), (u) => (wave ? wave(u) : 0) + bias * wf(u) * 0.44);
        ctx.fillStyle = k % 2 === 0 ? strandDark : strandLight;
        ctx.fill(sPath);
      }
    });
  }
  if (lineColor && lineWidth > 0) {
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.stroke(path);
  }
  return path;
}

export function softGlow(ctx, x, y, rx, ry, color, rot = 0) {
  ctx.save();
  ctx.translate(x, y);
  if (rot) ctx.rotate(rot);
  ctx.scale(1, ry / Math.max(1e-4, rx));
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  g.addColorStop(0, color);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function warpQuad(ctx, corners, opts = {}, drawUv = null) {
  const [p0, p1, p2, p3] = corners;
  const curl = typeof opts === 'number' ? opts : (opts.curl || 0);
  const at = (u, v) => {
    const tx = lerp(p0[0], p1[0], u), ty = lerp(p0[1], p1[1], u);
    const bx = lerp(p3[0], p2[0], u), by = lerp(p3[1], p2[1], u);
    const bow = Math.sin(u * Math.PI) * curl * (0.35 + 0.65 * v);
    return [lerp(tx, bx, v) + bow * 0.25, lerp(ty, by, v) - bow];
  };
  const path = new Path2D();
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const [x, y] = at(i / steps, 0);
    if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
  }
  for (let i = 1; i <= steps; i++) path.lineTo(...at(1, i / steps));
  for (let i = steps - 1; i >= 0; i--) path.lineTo(...at(i / steps, 1));
  for (let i = steps - 1; i >= 1; i--) path.lineTo(...at(0, i / steps));
  path.closePath();
  if (opts.fill) { ctx.fillStyle = opts.fill; ctx.fill(path); }
  if (drawUv) inside(ctx, path, () => drawUv({ ctx, at, path }));
  if (opts.stroke) { ctx.strokeStyle = opts.stroke; ctx.lineWidth = opts.lineWidth || 1.2; ctx.stroke(path); }
  return { path, at };
}

export const taperStroke = ink;
export const capsuleSegment = limb;

export function solveVerletChain(ax, ay, lengths, t, opts = {}) {
  const { gravity = [0, 1], wind = [0.35, 0], freq = 3.2, amp = 0.22, phase = 0 } = opts;
  const pts = [[ax, ay]];
  let x = ax, y = ay;
  const baseAngle = Math.atan2(gravity[1] + wind[1], gravity[0] + wind[0]);
  for (let i = 0; i < lengths.length; i++) {
    const u = (i + 1) / lengths.length;
    const flutter = Math.sin(t * freq - i * 0.72 + phase) * amp * (0.35 + 0.65 * u);
    const a = baseAngle + flutter;
    x += Math.cos(a) * lengths[i];
    y += Math.sin(a) * lengths[i];
    pts.push([x, y]);
  }
  return pts;
}

export function solveIK(ax, ay, tx, ty, l1, l2, bend = 1) {
  const dx = tx - ax, dy = ty - ay;
  const rawD = Math.hypot(dx, dy) || 1e-6;
  const maxReach = Math.max(1e-4, (l1 + l2) * 0.9995), minReach = Math.abs(l1 - l2) + 1e-4;
  const d = clamp(rawD, minReach, maxReach);
  const ex = ax + (dx / rawD) * d, ey = ay + (dy / rawD) * d;
  const cosA = clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
  const base = Math.atan2(ey - ay, ex - ax), ang = base + (bend >= 0 ? 1 : -1) * Math.acos(cosA);
  return [ax + Math.cos(ang) * l1, ay + Math.sin(ang) * l1, ex, ey];
}

export function dryBrush(ctx, input, width = 10, color = '#221e1a', opts = {}) {
  const { bristles = 7, dryness = 0.44, seed = 11, taperStart = 0.14, taperEnd = 0.36 } = opts;
  const fr = frenetFrames(sampleBezier(input, 30));
  if (!fr.length) return;
  const rnd = mulberry32(seed);
  ctx.save();
  ctx.fillStyle = color;
  for (let b = 0; b < bristles; b++) {
    const lane = bristles === 1 ? 0 : (b / (bristles - 1) - 0.5) * 0.92;
    const ph1 = rnd() * 20, ph2 = rnd() * 20, wt = 0.16 + rnd() * 0.18;
    const sub = ribbonPath(
      fr,
      (u) => {
        const env = Math.min(1, u / Math.max(0.02, taperStart), (1 - u) / Math.max(0.02, taperEnd));
        const n = 0.5 + 0.5 * Math.sin(u * 19 + ph1) * Math.cos(u * 11 + ph2);
        const gap = n < dryness * (0.35 + 0.65 * u) ? 0.04 : 1;
        return Math.max(0.08, width * wt * env * gap);
      },
      (u) => lane * width * (0.48 + 0.12 * Math.sin(u * 7 + ph1)),
    );
    ctx.fill(sub);
  }
  ctx.restore();
}

export function paperLayer(ctx, shape, tone = '#f2ead6', opts = {}) {
  const { deckle = '#fffaec', shadowColor = 'rgba(22,18,16,0.26)', sx = 4, sy = 6, blur = 5 } = opts;
  let p;
  if (Array.isArray(shape)) {
    p = new Path2D();
    shape.forEach(([x, y], i) => (i === 0 ? p.moveTo(x, y) : p.lineTo(x, y)));
    p.closePath();
  } else {
    p = toPath2D(shape);
  }
  ctx.save();
  ctx.shadowColor = shadowColor;
  ctx.shadowBlur = blur;
  ctx.shadowOffsetX = sx;
  ctx.shadowOffsetY = sy;
  ctx.fillStyle = tone;
  ctx.fill(p);
  ctx.shadowColor = 'transparent';
  inside(ctx, p, () => {
    ctx.strokeStyle = deckle;
    ctx.lineWidth = 2.2;
    ctx.translate(1, 1);
    ctx.stroke(p);
  });
  ctx.restore();
  return p;
}


export function createStage2D(width = 1920, height = 1080, scale = 1) {
  const mkCanvas = (w = width, h = height) => {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    const ctx = c.getContext('2d');
    if (scale !== 1) ctx.scale(scale, scale);
    return {
      canvas: c, ctx, width: w, height: h,
      clear() {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.restore();
      },
    };
  };
  let scratchA = null, scratchB = null;
  const ensureScratch = (w, h) => {
    if (!scratchA || scratchA.width !== w || scratchA.height !== h) {
      scratchA = mkCanvas(w, h);
      scratchB = mkCanvas(w, h);
    }
    return [scratchA, scratchB];
  };
  function put(dstCtx, src, opts = {}) {
    const { alpha = 1, blend = 'source-over', blur = 0, dx = 0, dy = 0, w = width, h = height } = opts;
    const img = src?.canvas || src;
    dstCtx.save();
    dstCtx.globalAlpha = clamp(alpha, 0, 1);
    dstCtx.globalCompositeOperation = blend;
    if (blur > 0) dstCtx.filter = `blur(${blur.toFixed(2)}px)`;
    dstCtx.drawImage(img, dx, dy, w, h);
    dstCtx.restore();
  }
  function camera(dstCtx, cam = {}, drawFn) {
    const { x = width / 2, y = height / 2, zoom = 1, roll = 0, parallax = 1 } = cam;
    const z = Math.max(0.05, 1 + (zoom - 1) * parallax);
    const ox = (x - width / 2) * parallax, oy = (y - height / 2) * parallax;
    dstCtx.save();
    dstCtx.translate(width / 2, height / 2);
    if (roll) dstCtx.rotate(roll * parallax);
    dstCtx.scale(z, z);
    dstCtx.translate(-width / 2 - ox, -height / 2 - oy);
    try { drawFn(dstCtx); } finally { dstCtx.restore(); }
  }
  function rimLight(targetLayer, opts = {}) {
    const { dx = 4, dy = 2, color = '#ffd09c', alpha = 0.85, blur = 0.6, blend = 'source-atop' } = opts;
    const lw = targetLayer.width || width, lh = targetLayer.height || height;
    const [a, b] = ensureScratch(lw, lh);
    a.clear();
    a.ctx.save();
    try {
      a.ctx.globalCompositeOperation = 'source-over';
      a.ctx.drawImage(targetLayer.canvas, 0, 0, lw, lh);
      a.ctx.globalCompositeOperation = 'destination-out';
      a.ctx.drawImage(targetLayer.canvas, dx, dy, lw, lh);
      a.ctx.globalCompositeOperation = 'source-in';
      a.ctx.fillStyle = color;
      a.ctx.fillRect(0, 0, lw, lh);
    } finally { a.ctx.restore(); }
    b.clear();
    put(b.ctx, a, { blur, w: lw, h: lh });
    put(targetLayer.ctx, b, { alpha, blend, w: lw, h: lh });
  }
  function halo(dstCtx, srcLayer, opts = {}) {
    const { color = '#ffa874', alpha = 0.28, blur = 10, dx = 2, dy = -2 } = opts;
    const lw = srcLayer.width || width, lh = srcLayer.height || height;
    const [a] = ensureScratch(lw, lh);
    a.clear();
    a.ctx.save();
    try {
      a.ctx.globalCompositeOperation = 'source-over';
      a.ctx.drawImage(srcLayer.canvas, 0, 0, lw, lh);
      a.ctx.globalCompositeOperation = 'source-in';
      a.ctx.fillStyle = color;
      a.ctx.fillRect(0, 0, lw, lh);
    } finally { a.ctx.restore(); }
    put(dstCtx, a, { alpha, blur, blend: 'screen', dx, dy, w: lw, h: lh });
  }
  function castShadow(dstCtx, srcLayer, opts = {}) {
    const { baseY = height * 0.82, skewX = 0.45, scaleY = 0.28, color = '#1e1634', alpha = 0.5, blur = 2.5 } = opts;
    const lw = srcLayer.width || width, lh = srcLayer.height || height;
    const [a] = ensureScratch(lw, lh);
    a.clear();
    a.ctx.save();
    try {
      a.ctx.globalCompositeOperation = 'source-over';
      a.ctx.drawImage(srcLayer.canvas, 0, 0, lw, lh);
      a.ctx.globalCompositeOperation = 'source-in';
      a.ctx.fillStyle = color;
      a.ctx.fillRect(0, 0, lw, lh);
    } finally { a.ctx.restore(); }
    dstCtx.save();
    dstCtx.globalAlpha = clamp(alpha, 0, 1);
    if (blur > 0) dstCtx.filter = `blur(${blur.toFixed(2)}px)`;
    dstCtx.translate(-skewX * baseY, baseY * (1 - scaleY));
    dstCtx.transform(1, 0, skewX, scaleY, 0, 0);
    dstCtx.drawImage(a.canvas, 0, 0, lw, lh);
    dstCtx.restore();
  }
  return { width, height, scale, layer: mkCanvas, put, camera, rimLight, halo, castShadow };
}


