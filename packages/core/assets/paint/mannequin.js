  // +z points towards the viewer. Shapes use canvas coordinates; fields live on the relief grid.
  function createRelief(W, H) {
    const r = { W, H, rw: 0, rh: 0, nx: null, ny: null, nz: null, depth: null, roughness: null, coverage: null,
      init, clear, dome, tube, poly, bump, withClip };
    let sx, sy;
    const clips = [];
    function init({ scale = r.scale ?? 0.5 } = {}) {
      if (!Number.isFinite(scale)) scale = r.scale ?? 0.5;
      const rw = Math.max(1, Math.round(W * scale)), rh = Math.max(1, Math.round(H * scale));
      if ((rw === r.rw && rh === r.rh) || clips.length || r.coverage?.some(v => v > 0)) return r;
      // Match the studio's canvas budget; never leave a half-resized set of channels.
      if (rw * rh > 12_000_000) throw new RangeError('Relief exceeds 12 million cells; reduce scale.');
      const fields = {};
      for (const name of ['nx', 'ny', 'nz', 'depth', 'roughness', 'coverage']) fields[name] = new Float32Array(rw * rh);
      Object.assign(r, fields, { scale, rw, rh });
      sx = rw / W; sy = rh / H;
      clear();
      return r;
    }
    function allowed(x, y) {
      for (const test of clips) if (!test(x, y)) return false;
      return true;
    }
    function clear() {
      if (!r.coverage) return;
      for (const [field, v] of [[r.nx, 0], [r.ny, 0], [r.nz, 1], [r.depth, -Infinity], [r.coverage, 0], [r.roughness, 0.65]]) {
        if (!clips.length) field.fill(v);
        else for (let i = 0; i < field.length; i++) if (allowed(i % r.rw, Math.floor(i / r.rw))) field[i] = v;
      }
    }
    function put(x, y, nx, ny, nz, z, rough, blend = 1) {
      const i = y * r.rw + x;
      z = Math.fround(clamp(z, -1, 2));
      if (blend <= 0 || z < r.depth[i] || !allowed(x, y)) return;
      const prior = r.coverage[i] * (1 - blend), cov = blend + prior;
      if (prior > 0) {
        nx = blend * nx + prior * r.nx[i]; ny = blend * ny + prior * r.ny[i]; nz = blend * nz + prior * r.nz[i];
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len; rough = (blend * rough + prior * r.roughness[i]) / cov;
      }
      r.nx[i] = nx; r.ny[i] = ny; r.nz[i] = nz; r.depth[i] = z; r.roughness[i] = rough; r.coverage[i] = cov;
    }
    // Bucket edge crossings by scanline once, rather than testing every contour edge at every pixel.
    function spans(pts, row, pad = 0) {
      const rows = new Map();
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [ax, ay] = pts[j], [bx, by] = pts[i];
        const lo = Math.max(-pad, Math.ceil(Math.min(ay, by) * sy - 0.5));
        const hi = Math.min(r.rh + pad, Math.ceil(Math.max(ay, by) * sy - 0.5));
        const slope = (bx - ax) / (by - ay);
        for (let y = lo; y < hi; y++) {
          if (!rows.has(y)) rows.set(y, []);
          rows.get(y).push(Math.ceil((ax + ((y + 0.5) / sy - ay) * slope) * sx - 0.5));
        }
      }
      for (const [y, xs] of rows) {
        xs.sort((a, b) => a - b);
        for (let k = 1; k < xs.length; k += 2) {
          const lo = Math.max(-pad, xs[k - 1]), hi = Math.min(r.rw + pad, xs[k]);
          if (hi > lo) row(y, lo, hi);
        }
      }
    }
    function mask(pts, pad = 0) {
      const runs = [];
      let x0 = r.rw, y0 = r.rh, x1 = 0, y1 = 0;
      spans(pts, (y, lo, hi) => {
        runs.push([y, lo, hi]); x0 = Math.min(x0, lo); x1 = Math.max(x1, hi);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1);
      }, pad);
      // One empty halo on every side makes the chamfer stencil branch-free.
      const w = Math.max(0, x1 - x0) + 2, h = Math.max(0, y1 - y0) + 2, data = new Uint8Array(w * h);
      for (const [y, lo, hi] of runs) {
        const base = (y - y0 + 1) * w + 1 - x0;
        data.fill(1, base + lo, base + hi);
      }
      return { data, w, h, x0, x1, y0, y1 };
    }
    function withClip(pts, fn, predicate) {
      init();
      const m = pts && mask(pts);
      clips.push((x, y) => (!m || (x >= m.x0 && x < m.x1 && y >= m.y0 && y < m.y1 &&
        m.data[(y - m.y0 + 1) * m.w + 1 + x - m.x0])) && (!predicate || predicate((x + 0.5) / sx, (y + 0.5) / sy)));
      try { return fn(); } finally { clips.pop(); }
    }
    function dome(cx, cy, rx, ry, { z = 0, height = 0.5, roughness = 0.6, blend = 1 } = {}) {
      blend = clamp(blend);
      if (!blend || !(rx > 0 && ry > 0)) return;
      init(); roughness = clamp(roughness);
      const x0 = Math.max(0, Math.floor((cx - rx) * sx)), x1 = Math.min(r.rw, Math.ceil((cx + rx) * sx));
      for (let y = Math.max(0, Math.floor((cy - ry) * sy)); y < Math.min(r.rh, (cy + ry) * sy); y++) {
        const ny = ((y + 0.5) / sy - cy) / ry;
        for (let x = x0; x < x1; x++) {
          const nx = ((x + 0.5) / sx - cx) / rx, t = 1 - nx * nx - ny * ny;
          if (t >= 0) { const nz = Math.sqrt(t); put(x, y, nx, ny, nz, z + height * nz, roughness, blend); }
        }
      }
    }
    function tube(frames, { roughness = 0.6, z = 0 } = {}) {
      init(); roughness = clamp(roughness);
      const edge = (f, sign) => [f.p[0] + sign * f.r * f.n[0], f.p[1] + sign * f.r * f.n[1]];
      const cross = (x, y, u, v) => x * v - y * u;
      for (let k = 1; k < frames.length; k++) {
        const a = frames[k - 1], b = frames[k], dx = b.p[0] - a.p[0], dy = b.p[1] - a.p[1];
        const ax = a.n[0] * a.r, ay = a.n[1] * a.r, vx = b.n[0] * b.r - ax, vy = b.n[1] * b.r - ay;
        // Invert the ruled strip P(t,u) = a.p + t*dp + u*(a.n*a.r + t*dv).
        const A = -cross(dx, dy, vx, vy), base = cross(dx, dy, ax, ay);
        spans([edge(a, -1), edge(b, -1), edge(b, 1), edge(a, 1)], (y, lo, hi) => {
          const py = (y + 0.5) / sy - a.p[1];
          for (let x = lo; x < hi; x++) {
            const px = (x + 0.5) / sx - a.p[0], B = cross(px, py, vx, vy) - base, C = cross(px, py, ax, ay);
            const q = -0.5 * (B + (B < 0 ? -1 : 1) * Math.sqrt(Math.max(0, B * B - 4 * A * C)));
            let t = C / q;
            if (!(t >= 0 && t <= 1) || (ax + t * vx) ** 2 + (ay + t * vy) ** 2 < 1e-12) t = q / A;
            if (!(t >= -1e-6 && t <= 1.000001)) continue;
            const ex = ax + vx * t, ey = ay + vy * t, span = ex * ex + ey * ey;
            if (span < 1e-12) continue;
            const u = clamp(((px - t * dx) * ex + (py - t * dy) * ey) / span, -1, 1);
            const nx = u * (a.n[0] + (b.n[0] - a.n[0]) * t), ny = u * (a.n[1] + (b.n[1] - a.n[1]) * t);
            const nz = Math.sqrt(Math.max(0.04, 1 - u * u)), norm = Math.hypot(nx, ny, nz);
            const depth = (a.z ?? z) * (1 - t) + (b.z ?? z) * t + (a.r + (b.r - a.r) * t) * nz / norm * 4 / Math.max(W, H);
            put(x, y, nx / norm, ny / norm, nz / norm, depth, roughness);
          }
        });
      }
    }
    function poly(pts, { z = 0, inflate = 0.35, bevel = 14, roughness = 0.65 } = {}) {
      init(); roughness = clamp(roughness);
      // Keep offscreen contours through the bevel width so a cropped shape doesn't bevel at the canvas border.
      // Beyond one canvas diagonal, remote boundaries cannot usefully be distinguished.
      // Limit the offscreen halo independently of the stamp's user-supplied bevel.
      const maxScratchCells = 16_000_000;
      const maxPad = (Math.sqrt((r.rw-r.rh)**2 + 4*maxScratchCells) - r.rw-r.rh) / 4;
      const pad = Math.min(1 + Math.ceil(Math.max(0, bevel) * Math.max(sx, sy)),
        Math.ceil(Math.hypot(r.rw, r.rh)), Math.floor(maxPad));
      const { data, w, h, x0, y0 } = mask(pts, pad), d = new Float32Array(data.length);
      for (let i = 0; i < data.length; i++) if (data[i]) d[i] = Infinity;
      const dx = 1 / sx, dy = 1 / sy, diag = Math.hypot(dx, dy);
      for (const step of [1, -1]) {
        for (let y = step > 0 ? 1 : h - 2; y > 0 && y < h - 1; y += step) {
          for (let x = step > 0 ? 1 : w - 2; x > 0 && x < w - 1; x += step) {
            const i = y * w + x, j = i - step * w;
            if (data[i]) d[i] = Math.min(d[i], d[i - step] + dx, d[j] + dy, d[j - 1] + diag, d[j + 1] + diag);
          }
        }
      }
      const xLo = Math.max(1, 1 - x0), xHi = Math.min(w - 1, 1 + r.rw - x0);
      const yLo = Math.max(1, 1 - y0), yHi = Math.min(h - 1, 1 + r.rh - y0);
      for (let y = yLo; y < yHi; y++) for (let x = xLo; x < xHi; x++) {
        const i = y * w + x;
        if (!data[i]) continue;
        const gx = (d[i - 1] - d[i + 1]) * sx, gy = (d[i - w] - d[i + w]) * sy, len = Math.hypot(gx, gy);
        const t = clamp((d[i] - 0.5 * Math.min(dx, dy)) / Math.max(0.01, bevel));
        const slope = len ? (1 - t) ** 2 * clamp(inflate * 2.6) : 0, nz = Math.sqrt(1 - slope * slope);
        put(x0 + x - 1, y0 + y - 1, gx / (len || 1) * slope, gy / (len || 1) * slope, nz,
          z + inflate * bevel * (1 - (1 - t) ** 3) * 4 / Math.max(W, H), roughness);
      }
    }
    function bump(x, y, gx, gy, strength = 1, zBias = 0) {
      if (!Number.isFinite(x+y+gx+gy+strength+zBias)) return;
      init(); x = Math.floor(x * sx); y = Math.floor(y * sy);
      if (x < 0 || y < 0 || x >= r.rw || y >= r.rh || !allowed(x, y)) return;
      const i = y * r.rw + x, nx = r.nx[i] + gx * strength, ny = r.ny[i] + gy * strength;
      const len = Math.hypot(nx, ny, r.nz[i]);
      r.nx[i] = len ? nx / len : 0; r.ny[i] = len ? ny / len : 0; r.nz[i] = len ? r.nz[i] / len : 1;
      r.depth[i] = clamp((r.coverage[i] ? r.depth[i] : 0) + zBias, -1, 2); r.coverage[i] = 1;
    }
    return r;
  }

  function paintDirection(v, d) {
    if (Array.isArray(v)) {
      const vx = Number(v[0]) || 0, vy = Number(v[1]) || 0, n = Math.hypot(vx, vy);
      return n > 1e-6 ? [vx / n, vy / n] : d;
    }
    if (typeof v === 'string') {
      const words = {
        up: [0, -1], top: [0, -1], north: [0, -1],
        down: [0, 1], bottom: [0, 1], south: [0, 1], vertical: [0, 1],
        left: [-1, 0], west: [-1, 0], right: [1, 0], east: [1, 0], horizontal: [1, 0],
        'upper-left': [-0.7071, -0.7071], 'top-left': [-0.7071, -0.7071], nw: [-0.7071, -0.7071],
        'upper-right': [0.7071, -0.7071], 'top-right': [0.7071, -0.7071], ne: [0.7071, -0.7071],
        'lower-left': [-0.7071, 0.7071], 'bottom-left': [-0.7071, 0.7071], sw: [-0.7071, 0.7071],
        'lower-right': [0.7071, 0.7071], 'bottom-right': [0.7071, 0.7071], se: [0.7071, 0.7071], diagonal: [0.7071, 0.7071],
      };
      const word = v.trim().toLowerCase();
      if (words[word]) return words[word];
      v = parseFloat(word);
    }
    return Number.isFinite(v) ? [Math.cos(v * Math.PI / 180), Math.sin(v * Math.PI / 180)] : d;
  }

  /** Fill a pressure ribbon in one pass: translucent ink never darkens at sample joins. */
  function inkRibbon(ctx, pts, opts = {}) {
    if (typeof pts === 'string') pts = polyOf(pts);
    const empty = { points: [], bounds: [0, 0, 0, 0] };
    if (!Array.isArray(pts)) return empty;
    const { color = '#2b2825', width = opts.size ?? 1.6, light = null, opacity = 1, seed = 1 } = opts;
    const closed = opts.closed ?? pts.closed ?? false, points = [];
    if (!Number.isFinite(width) || width <= 0) return empty;
    for (const pt of pts) {
      const x = pt?.x ?? pt?.[0], y = pt?.y ?? pt?.[1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const last = points[points.length - 1];
      const p = pt.w ?? pt.p ?? pt.pressure ?? pt[2];
      if (!last || x !== last[0] || y !== last[1]) points.push([x, y, Number.isFinite(p) ? p : undefined]);
    }
    if (closed && points.length > 1 && points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1]) points.pop();
    if (points.length < 2) return empty;
    let area = 0, perimeter = 0;
    for (let i = 0; i < points.length - Number(!closed); i++) {
      const a = points[i], b = points[(i + 1) % points.length];
      if (closed) area += a[0] * b[1] - a[1] * b[0];
      perimeter += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    const anchors = withPressure(points, opts.pressure ?? 1);
    const step = Math.min(2.4, perimeter / (closed ? 4 : 2));
    if (!(step > 0)) return empty;
    const path = resample(anchors, step, closed, !pts.straight && !opts.straight && opts.smooth !== false);
    const end = closed ? anchors[0] : anchors.at(-1);
    const last = path.at(-1);
    if (path.length > 1 && Math.hypot(last.x-end[0], last.y-end[1]) < step*1e-6) path.pop();
    path.push({ x: end[0], y: end[1], p: end[2], angle: closed ? path[0].angle : last.angle });

    const dist = [0], count = path.length - Number(closed);
    for (let i = 1; i < path.length; i++) dist.push(dist[i-1] + Math.hypot(path[i].x-path[i-1].x, path[i].y-path[i-1].y));
    const total = dist.at(-1), rand = rng(seed), tau = Math.PI * 2;
    const phase1 = rand()*tau, phase2 = rand()*tau;
    // On a loop each pressure wave returns to the same value and slope at the seam.
    const frequency = period => tau * (closed ? Math.round(total / period) / total : 1 / period);
    const k1 = frequency(45), k2 = frequency(110);
    const dir = paintDirection(light ?? (opts.broken > 0 ? 'upper-left' : null), [0,0]);
    const taper = clamp(opts.taper ?? .18, 0, .5), floor = clamp(opts.minWidthRatio ?? .2);
    const broken = clamp(opts.broken ?? 0), dry = clamp(opts.dry ?? 0), banks = [];
    for (let i = 0; i < count; i++) {
      const q = path[i], a = path[i ? i-1 : closed ? count-1 : 0], b = path[i+1 < count ? i+1 : closed ? 0 : i];
      const al = Math.hypot(q.x-a.x, q.y-a.y) || 1, bl = Math.hypot(b.x-q.x, b.y-q.y) || 1;
      const ax = (q.x-a.x)/al, ay = (q.y-a.y)/al, bx = (b.x-q.x)/bl, by = (b.y-q.y)/bl;
      const len = Math.hypot(ax+bx, ay+by);
      const nx = len > 1e-6 ? -(ay+by)/len : -by, ny = len > 1e-6 ? (ax+bx)/len : bx;
      const bend = (closed || (i > 0 && i < count-1)) ? clamp((1-ax*bx-ay*by)/2) : 0;
      const d = dist[i], toTip = Math.min(d, total-d);
      const tip = closed || !taper ? 1 : floor + (1-floor)*Math.sin(Math.PI/2 * clamp(toTip/(total*taper)));
      const w1 = Math.sin(d*k1+phase1), w2 = Math.sin(d*k2+phase2);
      const wave = 1 + .14*w1 + .08*w2;
      const pressure = clamp(q.p, 0, 8) * wave;
      const f = (area > 0 ? -1 : 1) * (nx*dir[0] + ny*dir[1]);
      let r = width/2 * pressure * tip * (1+.28*Math.sqrt(bend)) *
        (f < 0 ? 1+.28*(-f) : Math.max(.16, 1-f*(.65+.35*broken)));
      if (broken > .35 && f > 0) {
        const threshold = 1.24 - .21*broken;
        r *= 1 - smooth(threshold-.09, threshold, f*clamp(q.p)*wave);
      }
      const grazing = (.5 + .5*w2) * (light == null ? 1 : clamp(.4 + .6*f));
      const gap = .25 * dry * smooth(.35,.85,grazing) * smooth(1.5,4,r) * (closed ? 1 : smooth(0,2.4,toTip));
      banks.push({ x:q.x, y:q.y, nx, ny, r, gap });
    }
    if (closed) banks.push(banks[0]);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    function bound(x,y) {
      x0 = Math.min(x0,x); y0 = Math.min(y0,y); x1 = Math.max(x1,x); y1 = Math.max(y1,y);
    }
    function vertex(q, t, first) {
      const x = q.x + q.r*q.nx*t, y = q.y + q.r*q.ny*t;
      if (first) ctx.moveTo(x,y); else ctx.lineTo(x,y);
      bound(x,y);
    }
    function cap(q, sign) {
      if (2*q.r <= .6) return;
      const angle = Math.atan2(sign*q.ny,sign*q.nx);
      ctx.moveTo(q.x+sign*q.r*q.nx,q.y+sign*q.r*q.ny);
      ctx.arc(q.x,q.y,q.r,angle,angle-Math.PI,true); ctx.closePath();
      bound(q.x-q.r,q.y-q.r); bound(q.x+q.r,q.y+q.r);
    }
    ctx.save();
    try {
      ctx.fillStyle = Array.isArray(color) ? rgbCss(color, color[3] ?? 1) : color;
      if (opts.blend) ctx.globalCompositeOperation = BLENDS_IN[opts.blend] ?? opts.blend;
      ctx.globalAlpha *= clamp(opacity);
      ctx.beginPath();
      for (let i = 0; i < banks.length;) {
        if (!banks[i].r) { i++; continue; }
        const start = Math.max(0,i-1);
        while (i < banks.length && banks[i].r) i++;
        const stop = Math.min(i,banks.length-1);
        // Include the zero station at each lift. Channels are missing pigment, never erasures.
        const strips = dry ? 3 : 1;
        for (let j = 0; j < strips; j++) {
          const hi = 1-2*j/strips, lo = 1-2*(j+1)/strips;
          for (let k = start; k <= stop; k++) vertex(banks[k],hi-(j ? banks[k].gap : 0),k === start);
          for (let k = stop; k >= start; k--) vertex(banks[k],lo+(j+1 < strips ? banks[k].gap : 0),false);
          ctx.closePath();
        }
        if (!closed && start === 0) cap(banks[start],-1);
        if (!closed && stop === banks.length-1) cap(banks[stop],1);
      }
      ctx.fill();
    } finally { ctx.restore(); }
    return { points: path, bounds: x1 < x0 ? empty.bounds : [x0,y0,x1-x0,y1-y0] };
  }

  /** A material is laid out in surface pixels, then its entire mark (not just its anchor)
   * is projected. Thus spacing, thickness and joints shrink together on a receding plane. */
  function materialFrame(quad, w, h) {
    const [a,b,c,d] = quad;
    const dx1 = b[0]-c[0], dx2 = d[0]-c[0], sx = a[0]-b[0]+c[0]-d[0];
    const dy1 = b[1]-c[1], dy2 = d[1]-c[1], sy = a[1]-b[1]+c[1]-d[1];
    const det = dx1*dy2-dx2*dy1;
    if (Math.abs(det) < 1e-6) return null;
    const g = (sx*dy2-sy*dx2)/det, k = (dx1*sy-dy1*sx)/det;
    if (Math.min(1+g,1+k,1+g+k) < 1e-5) return null;
    return ([x,y]) => {
      const u = x/w, v = y/h, den = 1+g*u+k*v;
      return [(a[0]+(b[0]*(1+g)-a[0])*u+(d[0]*(1+k)-a[0])*v)/den,
        (a[1]+(b[1]*(1+g)-a[1])*u+(d[1]*(1+k)-a[1])*v)/den];
    };
  }

  const materialRing = (rand, x, y, rx, ry, n, rough = 0) => Array.from({ length: n }, (_, i) => {
      const a = i * 2 * Math.PI / n, r = rough ? 1 - rough * rand() : 1;
      return [x + rx * Math.cos(a) * r, y + ry * Math.sin(a) * r];
    });

// Construction geometry only: projected bones, swept masses and cloth under tension.
const mannequinProjectedPoints = new WeakSet();
function createMannequins({ W, H, seed, rigStore, anatomyAlerts, recordAutoPins, measureAnatomy, ctx, relief, inkRibbon }) {
  const radians = a => a * Math.PI / 180;
  const mix = (a, b, t) => a + (b-a)*t;
  const plus = (p, v, k) => p.map((x, i) => x + k*v[i]);
  const delta = (a, b) => b.map((x, i) => x-a[i]);
  const unit = v => { const n = Math.hypot(...v) || 1; return v.map(x => x/n); };
  const between = (a, b, t) => a.map((x, i) => mix(x, b[i], t));
  const cross = (a, b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
  const bounds = pts => {
    if (!pts.length) return [0,0,0,0];
    let x = Infinity, y = Infinity, X = -Infinity, Y = -Infinity;
    for (const p of pts) { x = Math.min(x,p[0]); y = Math.min(y,p[1]); X = Math.max(X,p[0]); Y = Math.max(Y,p[1]); }
    return [x,y,X-x,Y-y];
  };
  const lightAngles = { 'upper-left': -135, 'top-left': -135, 'upper-right': -45, 'top-right': -45, top: -90, left: 180, right: 0, bottom: 90 };
  const depthUnit = 4/Math.max(W,H);
  // Only solved rig coordinates use pixels for Z. Never infer units from magnitude.
  const projected = mannequinProjectedPoints;
  const depthOf = (p, fallback = 0) => p[2] == null ? fallback : p[2]*(projected.has(p) ? depthUnit : 1);
  const lightDir = light => {
    if (Array.isArray(light)) return unit(light);
    const deg = typeof light === 'number' ? light : (lightAngles[light] ?? -135);
    return [Math.cos(radians(deg)), Math.sin(radians(deg))];
  };
  function path(pts, closed) {
    ctx.beginPath();
    pts.forEach(([x,y], i) => i ? ctx.lineTo(x,y) : ctx.moveTo(x,y));
    if (closed) ctx.closePath();
  }
  function fill(pts, color) { path(pts, true); ctx.fillStyle = color; ctx.fill(); }
  function stroke(pts, ink, closed = false, light) {
    if (!ink) return;
    inkRibbon(ctx, pts, { seed, width:1, color:'#393836', ...ink, closed, light:lightDir(ink.light ?? light) });
  }
  // [station, blend from proximal r0 to distal r1, outer scale, inner scale].
  const limbs = {
    upperArm: [[0,0,.94,.94],[.16,0,1.18,1],[.30,.15,1.08,.98],[.46,.24,1,1.15],[.64,.38,1.06,1.19],[.74,.58,1.03,1.08],[.86,.85,1,1.02],[1,1,1,1]],
    forearm: [[0,0,1,1],[.12,0,1.12,.98],[.24,0,1.16,.98],[.36,.10,1.11,1.01],[.58,.53,.99,1.04],[.84,.94,.98,1],[1,1,1,1]],
    thigh: [[0,0,1,1],[.18,0,1.12,.95],[.38,.16,1.11,.98],[.56,.34,1.08,1.01],[.82,.85,.97,1.06],[.92,1,.95,.97],[.96,1,1.06,1.04],[1,1,1,1]],
    shin: [[0,0,1,1],[.16,0,1.13,.97],[.28,0,1.18,.97],[.44,.14,1.12,1],[.63,.62,1,1.02],[.76,1,.91,.92],[.88,1,.88,.89],[.94,1,.90,.92],[1,1,1,1]],
    neck: [[0,0,1,1],[.28,.25,.95,1.02],[.70,.75,.94,.97],[1,1,1,1]],
  };
  // Rows use pixel radii. widths triples keep legacy [t,r,offset]; opts.profile
  // triples are [t,rPlus,rMinus]. A fourth 'radii' or 'offset' overrides either
  // default per row. Positive offsets shift toward +normal before chirality.
  function widthBanks(rows, legacy) {
    return rows.map(([t,r,v,mode]) => (mode === 'offset' || (legacy && mode == null))
      ? [t,r+(v ?? 0),r-(v ?? 0)] : [t,r,v ?? r]).sort((a,b)=>a[0]-b[0]);
  }
  function sweep(points, widths, opts = {}) {
    if (!Array.isArray(points) || points.length < 2) return { outline: [], spine: [], bounds: [0,0,0,0] };
    // Carry source station through the same resampler as XY; nearby/self-crossing
    // bones can have entirely different Z and radii at coincident screen positions.
    const indexed = points.map(([x,y],i) => [x,y,i]);
    indexed.straight = points.straight || points.length === 2;
    const samples = resample(indexed, 2, false);
    const last = points[points.length-1];
    samples.push({ x: last[0], y: last[1], p: points.length-1 });
    const stations = Array.isArray(opts.profile) && opts.profile.length ? widthBanks(opts.profile,false)
      : Array.isArray(widths?.[0]) ? widthBanks(widths,true) : null;
    const muscle = !stations && Object.hasOwn(limbs,opts.limb) && limbs[opts.limb];
    const r0 = widths?.[0] ?? widths ?? .7, r1 = widths?.at?.(-1) ?? r0;
    const banks = muscle ? muscle.map(([t,d,a,b]) => [t,mix(r0,r1,d)*a,mix(r0,r1,d)*b]) : stations;
    const spine = samples.map(q => [q.x,q.y]);
    let station = 0, distance = 0;
    const lengths = spine.map((p,i) => distance += i ? Math.hypot(...delta(spine[i-1],p)) : 0);
    // Catmull–Rom's parameter does not advance uniformly in space. Distribute Z
    // and joint widths by distance between source stations, even on tight bends.
    const jointArcs = [0];
    for (let i=1;i<samples.length;i++) while (jointArcs.length <= samples[i].p) {
      const u = clamp((jointArcs.length-samples[i-1].p)/(samples[i].p-samples[i-1].p || 1));
      jointArcs.push(mix(lengths[i-1],lengths[i],u));
    }
    const frames = samples.map((q, i) => {
      const t = lengths[i]/(distance || 1), j = Math.min(Math.floor(q.p),points.length-2);
      const u = clamp((lengths[i]-jointArcs[j])/(jointArcs[j+1]-jointArcs[j] || 1));
      const z = mix(depthOf(points[j],opts.z),depthOf(points[j+1],opts.z),u);
      const tangent = distance ? unit(delta(spine[Math.max(0,i-1)], spine[Math.min(spine.length-1,i+1)])) : [1,0];
      const n = [-tangent[1], tangent[0]];
      // Without separate widths, preserve the original per-anchor radius form.
      let r = widths == null && !banks && !projected.has(points[j]) ?
        mix(points[j][2] ?? .7,points[j+1][2] ?? .7,u) : r0, offset = 0;
      if (banks?.length) {
        while (station+1 < banks.length && banks[station+1][0] < t) station++;
        const a = banks[station], b = banks[Math.min(station+1,banks.length-1)];
        const f = clamp((t-a[0])/(b[0]-a[0] || 1)), ease = muscle ? f*f*(3-2*f) : f;
        const left = mix(a[1],b[1],ease), right = mix(a[2],b[2],ease);
        offset = (left-right)*0.5*(opts.chirality === -1 ? -1 : 1);
        r = (left+right)*0.5;
      } else if (widths?.length) {
        const k = widths.length === points.length ? j+u : t*(widths.length-1), lo = Math.floor(k);
        r = mix(widths[lo],widths[Math.min(lo+1,widths.length-1)],k-lo);
      }
      const taper = opts.cap === 'taper' ? Math.min(1,t*7,(1-t)*7) : 1;
      return { p: plus(spine[i],n,taper*offset), n, r: Math.max(0,r)*taper, z };
    });
    const edge = k => frames.map(f => plus(f.p,f.n,k*f.r));
    function cap(f, sign) {
      if (opts.cap && opts.cap !== 'round') return [];
      return Array.from({length:11}, (_,i) => {
        const a = Math.PI*(i+1)/12;
        return plus(plus(f.p,f.n,sign*f.r*Math.cos(a)),[f.n[1],-f.n[0]],sign*f.r*Math.sin(a));
      });
    }
    const left = edge(1), right = edge(-1), startCap = cap(frames[0],-1), endCap = cap(frames.at(-1),1);
    const outline = [...left, ...endCap, ...right.slice().reverse(), ...startCap];
    if (relief && opts.relief !== false) {
      const roughness = opts.roughness ?? .58;
      relief.tube(frames,{ roughness, z:opts.z ?? 0 });
      for (const [f,arc,positive,negative] of [[frames[0],startCap,left[0],right[0]],[frames.at(-1),endCap,right.at(-1),left.at(-1)]]) {
        if (!arc.length || f.r <= 0) continue;
        relief.withClip([negative,...arc,positive], () => relief.dome(...f.p,f.r,f.r,{z:f.z,height:f.r*depthUnit,roughness}));
      }
    }
    const medium = opts.medium ?? 'gouache', color = opts.color ?? '#a29b90', light = lightDir(opts.light);
    ctx.save();
    if (medium === 'wash') ctx.globalAlpha *= 0.58;
    fill(outline,color);
    if (medium !== 'flat' || opts.shadowColor || opts.rimColor) {
      const paintBand = (side, inner, pigment, opacity) => {
        ctx.save(); ctx.globalAlpha *= opacity;
        const outer = [], innerEdge = [];
        for (const {p,n,r} of frames) {
          const facing = n[0]*light[0]+n[1]*light[1];
          const k = side*(facing >= 0 ? 1 : -1);
          outer.push(plus(p,n,r*k)); innerEdge.push(plus(p,n,r*k*(1-(1-inner)*Math.abs(facing))));
        }
        fill([...outer,...innerEdge.reverse()],pigment); ctx.restore();
      };
      paintBand(-1,0.16,opts.shadowColor ?? '#37332f',medium === 'cel' ? 0.78 : 0.37);
      if (medium === 'gouache' || medium === 'wash') paintBand(-1,0.55,opts.shadowColor ?? '#37332f',0.18);
      paintBand(1,0.80,opts.rimColor ?? '#ece6da',0.64);
    }
    stroke(outline, opts.ink === undefined && medium === 'ink' ? {} : opts.ink, true, opts.light);
    ctx.restore();
    return { outline, spine, bounds: bounds(outline) };
  }

  function drape(opts = {}) {
    const anchors = opts.anchors ?? opts.top;
    if (!anchors || anchors.length < 2) throw new Error('drape needs at least two anchors');
    const length = opts.length ?? H*0.22, wind = opts.wind ?? [0,0];
    const gravity = Array.isArray(opts.gravity) ? opts.gravity : [0,opts.gravity ?? 1];
    const down = [gravity[0]*length+wind[0], gravity[1]*length+wind[1]];
    const rand = rng((opts.seed ?? seed) + Math.round(anchors[0][0]*31 + anchors[0][1]*13));
    const n = clamp(Math.round(opts.folds ?? 4),2,8), stops = [0];
    for (let i = 1; i < n; i++) stops.push((i-0.32+rand()*0.64)/n);
    stops.push(1);
    // Pinned catenaries: zero sag at each support; gravity controls the direction of sag.
    const sag = t => (Math.cosh(1)-Math.cosh(2*t-1))/(Math.cosh(1)-1);
    function at(points,t) {
      const u = t*(points.length-1), i = Math.min(Math.floor(u),points.length-2);
      return between(points[i].slice(0,2),points[i+1].slice(0,2),u-i);
    }
    const g = unit(gravity), center = at(anchors,0.5), extent = bounds(anchors)[2];
    const topAt = t => {
      const u = t*(anchors.length-1);
      return plus(at(anchors,t),g,sag(u%1)*Math.min(Math.abs(length)*0.09,extent*0.12));
    };
    const hemAt = t => {
      if (opts.hem?.length >= 2) return at(opts.hem,t);
      const a = at(anchors,t), i = Math.max(0,stops.findIndex(v => v >= t)-1);
      const localU = (t-stops[i])/Math.max(1e-4, stops[i+1]-stops[i]);
      // Natural alternating S-wave pipe folds (outward crest + inward flute) plus gentle global catenary hang
      const sign = i % 2 === 0 ? 1 : -0.65;
      const wave = Math.sin(localU * Math.PI) * sign * Math.abs(length) * (stops[i+1]-stops[i]) * 0.14;
      const globalHang = sag(t) * Math.abs(length) * 0.055;
      return plus([a[0]+(a[0]-center[0])*(opts.flare ?? 0.42)+down[0]*(0.65 + 0.35*t),a[1]+down[1]],g,globalHang + wave);
    };
    const ts = [...new Set([...Array.from({length:65},(_,i)=>i/64),...stops,...anchors.map((_,i)=>i/(anchors.length-1)),...(opts.hem ?? []).map((_,i,arr)=>i/Math.max(1,arr.length-1))])].sort((a,b)=>a-b);
    const hem = ts.map(hemAt), outline = [...ts.map(topAt),...hem.slice().reverse()];
    const depthAt = (pts,t) => {
      const k = t*(pts.length-1), i = Math.min(Math.floor(k),pts.length-2);
      return mix(depthOf(pts[i],opts.z),depthOf(pts[i+1],opts.z),k-i);
    };
    const clothZ = (t,u) => mix(depthAt(anchors,t),depthAt(opts.hem?.length >= 2 ? opts.hem : anchors,t),u);
    const record = relief && opts.relief !== false;
    if (record) relief.poly(outline,{ inflate:.18, z:opts.z ?? 0, roughness:.72 });
    const color = opts.color ?? '#aaa297', medium = opts.medium ?? 'gouache';
    const targetCtx = ctx;
    const buf = medium === 'wash' && typeof document !== 'undefined' ? document.createElement('canvas') : null;
    if (buf) { buf.width = W; buf.height = H; ctx = buf.getContext('2d'); }
    ctx.save();
    fill(outline,color); ctx.save(); path(outline,true); ctx.clip();
    if (opts.backColor) fill([...hem.map(p=>plus(p,g,-Math.abs(length)*0.035)),...hem.slice().reverse()],opts.backColor);
    const folds = [];
    const foldOpts = { ...opts, color, medium: medium === 'wash' ? 'gouache' : medium, roughness:.72, cap:'flat', ink:null };
    function drawFolds() {
      for (let i = 0; i < n; i++) {
        const t = mix(stops[i],stops[i+1],0.35+rand()*0.3), b = hemAt(t);
        const pin = mix(t, Math.round(t*(anchors.length-1))/(anchors.length-1),0.54), a = topAt(pin);
        const width = Math.max(1,extent*(stops[i+1]-stops[i])*(0.19+rand()*0.21));
        const curve = Array.from({length:13},(_,j) => {
          const u = j/12;
          return [...plus(between(a,b,u),[wind[0]*0.22+(t-0.5)*width*0.6,wind[1]*0.22+length*0.04],sag(u)),clothZ(mix(pin,t,u),u)+2.52*depthUnit];
        });
        folds.push(curve.map(p=>p.slice(0,2)));
        sweep(curve,[[0,0],[0.42,width*0.56],[0.88,width],[1,width*0.55]],foldOpts);
      }
      const point = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
      const pinch = opts.pinch;
      const pinches = point(pinch) || point(pinch?.at) ? [pinch] : Array.isArray(pinch) ? pinch.slice() : [];
      const rig = opts.joints?.joints ?? opts.joints;
      function bend(before, at, after) {
        if (![before,at,after].every(point)) return;
        // Test the unflattened bones; a bent elbow can project to a straight line.
        const ray = p => unit([p[0]-at[0],p[1]-at[1],(p[2] ?? 0)-(at[2] ?? 0)]);
        const a = ray(before), b = ray(after);
        if (!Math.hypot(...a) || !Math.hypot(...b) || a.reduce((v,x,i)=>v+x*b[i],0) <= -Math.cos(radians(25))+1e-12) return;
        pinches.push({ at, dir:[a[0]+b[0],a[1]+b[1]] });
      }
      if (rig) {
        for (const side of ['l','r']) {
          bend(rig[side+'Shoulder'],rig[side+'Elbow'],rig[side+'Hand']);
          bend(rig[side+'Hip'],rig[side+'Knee'],rig[side+'Foot']);
        }
        bend(rig.pelvis,rig.waist,rig.chest);
      }
      const light = lightDir(opts.light);
      for (const p of pinches) {
        const at = point(p) ? p : p?.at;
        if (!point(at)) continue;
        const origin = at.slice(0,2), span = p.radius ?? Math.max(3,Math.min(extent,Math.abs(length))*.28);
        const count = Math.min(256, Math.floor(p.count ?? 4));
        if (!(span > 0 && count > 0 && Number.isFinite(span) && Number.isFinite(count))) continue;
        // dir is a canvas vector or clockwise degrees from +X. The default fan
        // points into the fabric; light picks which lip of each groove is raised.
        let dir = point(p.dir) ? p.dir : typeof p.dir === 'number' ? lightDir(p.dir) : null;
        if (!dir || Math.hypot(...dir) < 1e-8) dir = delta(origin,between(center,hemAt(.5),.5));
        const angle = Math.atan2(dir[1],dir[0]);
        for (let k = 0; k < count; k++) {
          const fan = count === 1 ? 0 : 2*k/(count-1)-1, theta = angle+fan*.52;
          const axis = [Math.cos(theta),Math.sin(theta)], n = [-axis[1],axis[0]];
          const side = n[0]*light[0]+n[1]*light[1] >= 0 ? 1 : -1;
          const reach = span*(1-.15*Math.abs(fan)), width = Math.max(.7,reach*.055);
          const groove = [], ridge = [];
          const sample = t => {
            const belly = Math.sin(Math.PI*t);
            return [plus(plus(origin,axis,t*reach),n,fan*reach*.07*belly),side*width*belly];
          };
          for (let i = 0; i <= 12; i++) {
            const [q,w] = sample(i/12);
            groove.push(plus(q,n,-.67*w)); ridge.push(plus(q,n,.52*w));
          }
          ctx.save(); ctx.globalAlpha *= .36;
          const nib = { seed:opts.seed ?? seed, taper:.46, minWidthRatio:.03 };
          inkRibbon(ctx,groove,{...nib,width:width*1.15,color:opts.shadowColor ?? '#37332f'});
          inkRibbon(ctx,ridge,{...nib,width:width*0.85,color:opts.rimColor ?? '#ece6da'});
          ctx.restore();
          if (!record) continue;
          // Stamp each relief texel at most once per bank, even on half-scale fields.
          const sx = (relief.rw ?? W)/W, sy = (relief.rh ?? H)/H;
          const steps = Math.max(2,Math.ceil(reach*Math.hypot(axis[0]*sx,axis[1]*sy)));
          const seen = new Set();
          for (let i = 1; i < steps; i++) {
            const [q,w] = sample(i/steps);
            for (const sign of [-1,1]) {
              const [x,y] = plus(q,n,sign*w*.7), cell = Math.floor(y*sy)*relief.rw + Math.floor(x*sx);
              if (seen.has(cell)) continue;
              seen.add(cell);
              const strength = sign*w/width;
              relief.bump(x,y,n[0]*strength,n[1]*strength,.22,sign*Math.abs(strength)*.03);
            }
          }
        }
      }
    }
    if (record) relief.withClip(outline,drawFolds); else drawFolds();
    ctx.restore(); stroke(outline,opts.ink === undefined && medium === 'ink' ? {} : opts.ink,true,opts.light); ctx.restore();
    if (buf) {
      ctx = targetCtx;
      ctx.save(); ctx.globalAlpha *= (opts.opacity ?? 0.86); ctx.drawImage(buf, 0, 0); ctx.restore();
    }
    return { outline, hem, folds, bounds:bounds(outline), color };
  }

  // Sagittal angles of upper/lower bones, measured from vertical. Pose changes the skeleton, not its costume.
  const poses = {
    stand: [[0,0,0,0],[0,0,0,0]], contrapposto: [[4,-8,8,18],[-3,0,-6,9]],
    walk: [[26,-4,-18,6],[-22,-30,22,34]], stride: [[44,12,-34,-12],[-28,-46,34,56]],
    run: [[58,12,-52,-6],[-26,-98,50,106]], leap: [[76,10,-72,22],[-38,-80,92,142]],
    sit: [[85,1,24,56],[88,-6,16,45]], kneel: [[15,-86,4,23],[78,2,12,60]],
    crouch: [[70,-55,30,80],[65,-60,42,68]], reach: [[6,0,112,168],[-7,-4,-14,8]],
    guard: [[17,-15,46,132],[-12,-31,32,146]],
  };
  const builds = { slender:0.76, average:1, athletic:1.09, broad:1.22, stocky:1.34, elder:0.88 };
  function rotate([x,y,z], yaw, pitch, tilt = 0) {
    const a = radians(yaw), b = radians(pitch), c = radians(tilt);
    const X = x*Math.cos(a)+z*Math.sin(a), Z = z*Math.cos(a)-x*Math.sin(a);
    const Y = y*Math.cos(b)-Z*Math.sin(b);
    return [X*Math.cos(c)-Y*Math.sin(c), X*Math.sin(c)+Y*Math.cos(c), y*Math.sin(b)+Z*Math.cos(b)];
  }
  function solve(spec, id) {
    const height = Math.max(1,spec.height ?? H*0.52), h = height/clamp(spec.heads ?? 6.8,2.5,8.5);
    const body = height-h, leg = body*0.565, torso = body-leg;
    const bulk = clamp(spec.bulk ?? (typeof spec.build === 'number' ? spec.build : builds[spec.build]) ?? 1,0.65,1.5);
    const shoulder = body*(spec.shoulderRatio ?? 0.242)*bulk/2, hip = body*(spec.hipRatio ?? 0.166)*bulk/2;
    const yaw = clamp(spec.yaw ?? 0,-180,180), pitch = clamp(spec.pitch ?? 0,-40,40);
    const weight = clamp(spec.contrapposto ?? (spec.pose === 'contrapposto' ? 0.7 : 0),-1,1);
    const lean = Array.isArray(spec.lean) ? spec.lean : [spec.lean ?? (spec.build === 'elder' ? 9 : 0),0];
    const upper = p => rotate(rotate(p,spec.twist ?? 0,lean[0],lean[1] ?? 0),yaw,pitch);
    const lower = p => rotate(p,yaw,pitch);
    // Lean pivots at the waist. Rotating the waist with the chest would leave
    // pelvis–waist–chest collinear even in a deep bow.
    const pivot = [0,-torso*.21,0], waist = lower(pivot);
    const torsoPoint = p => plus(waist,upper(delta(pivot,p)),1);
    const j = { pelvis:[0,0,0], waist, chest:torsoPoint([0,-torso*0.65,0]), neck:torsoPoint([0,-torso*0.94,0]), head:torsoPoint([0,-torso-h*0.5,0]) };
    const angles = poses[spec.pose] ?? poses.stand;
    const lengths = [leg*0.51,leg*0.49,body*0.205,body*0.195];
    for (const [i,side] of ['l','r'].entries()) {
      const sign = i*2-1, [thigh,shin,arm,forearm] = angles[i];
      const extend = (from, len, deg, spread, project) => {
        const a = radians(deg), b = radians(spread);
        return plus(from,project([len*Math.sin(b), len*Math.cos(a)*Math.cos(b), len*Math.sin(a)*Math.cos(b)]),1);
      };
      j[side+'Hip'] = lower([sign*hip,sign*hip*weight*0.16,0]);
      j[side+'Knee'] = extend(j[side+'Hip'],lengths[0],thigh,sign*4+weight*6,lower);
      j[side+'Foot'] = extend(j[side+'Knee'],lengths[1],shin,weight*3,lower);
      j[side+'Shoulder'] = torsoPoint([sign*shoulder,-torso*0.84-sign*shoulder*weight*0.13,0]);
      j[side+'Elbow'] = extend(j[side+'Shoulder'],lengths[2],arm,sign*9,upper);
      j[side+'Hand'] = extend(j[side+'Elbow'],lengths[3],forearm,sign*4,upper);
    }
    const base = spec.pelvis ? j.pelvis : spec.waist ? j.waist : [(j.lFoot[0]+j.rFoot[0])/2,Math.max(j.lFoot[1],j.rFoot[1])];
    const target = spec.pelvis ?? spec.waist ?? spec.feet ?? [W/2,H*0.9];
    const offset = [target[0]-base[0],target[1]-base[1]], alerts = [];
    for (const p of Object.values(j)) { p[0]+=offset[0]; p[1]+=offset[1]; }
    for (const [i,side] of ['l','r'].entries()) {
      for (const arm of [true,false]) {
        const tip = side+(arm?'Hand':'Foot'), goal = spec[tip];
        if (!goal) continue;
        const root = j[side+(arm?'Shoulder':'Hip')], toward = [goal[0],goal[1],goal[2] ?? j[tip][2]];
        if (arm && toward[1] < root[1]) {
          const lift = Math.min(h*0.22,(root[1]-toward[1])*0.22);
          root[1]-=lift; root[0]+=clamp((toward[0]-root[0])/h,-1,1)*lift*0.48;
        }
        const axis = unit(delta(root,toward)), d = Math.hypot(...delta(root,toward));
        if (!d) axis[1]=1;
        const pole = lower([arm ? (i*2-1)*0.72 : 0,0.25,arm ? -1 : 1]);
        let perp = unit(cross(cross(axis,pole),axis));
        if (!Math.hypot(...perp)) perp = unit(cross(axis,Math.abs(axis[0])<0.9 ? [1,0,0] : [0,1,0]));
        const l1 = lengths[arm?2:0], l2 = lengths[arm?3:1];
        const ik = solveTwoBone2D([0,0],[d,0],l1,l2);
        j[side+(arm?'Elbow':'Knee')] = plus(plus(root,axis,ik.mid[0]),perp,ik.mid[1]);
        j[tip] = plus(root,axis,ik.end[0]);
        if (d > (l1+l2)*1.06) alerts.push(`${id}.${tip} target exceeds limb reach`);
      }
    }
    return { id, joints:j, height, yaw, pitch, h, bulk, hip, shoulder, lookAt:spec.lookAt, tilt:spec.headTilt ?? 0, alerts };
  }

  function mannequin(idOrSpec, maybeSpec) {
    const named = typeof idOrSpec === 'string', spec = named ? maybeSpec : idOrSpec;
    const id = named ? idOrSpec : spec?.id ?? 'mannequin', key = 'mannequin:'+id;
    const state = spec || !named ? solve(spec ?? {},id) : rigStore.get(key);
    if (!state) throw new Error(`No solved mannequin named ${id}`);
    const { joints:j, h, hip, shoulder, bulk } = state;
    Object.values(j).forEach(p=>projected.add(p));
    if (spec || !named) rigStore.set(key,state);
    function headFrame(opts = {}) {
      const center = j.head, radius = h/2, look = opts.lookAt ?? state.lookAt;
      const yaw = opts.yaw ?? (look ? Math.atan2(look[0]-center[0],h)*180/Math.PI : state.yaw);
      const pitch = opts.pitch ?? (look ? -Math.atan2(look[1]-center[1],h)*180/Math.PI : state.pitch);
      const tilt = opts.tilt ?? state.tilt;
      const at = (x,y,z) => {
        const p = plus(center,rotate([x*radius,y*radius,z*radius],yaw,pitch,tilt),1);
        projected.add(p); return p;
      };
      const lEye = at(-0.32,-0.09,0.69), rEye = at(0.32,-0.09,0.69);
      return { center,cranium:center,radius,jaw:[at(-0.56,0.48,0.21),at(0.56,0.48,0.21)], chin:at(0,1,0.26),
        eyeLine:[lEye,rEye], browLine:[at(-0.41,-0.24,0.64),at(0.41,-0.24,0.64)], lEye,rEye,
        nose:at(0,0.19,0.94), mouth:at(0,0.50,0.66), lEar:at(-0.76,0.05,0), rEar:at(0.76,0.05,0), crown:at(0,-1,0), neckBase:j.neck, yaw,pitch,tilt };
    }
    const f = headFrame(), parts = {};
    function segment(name,from,to,r0,r1) {
      const v = delta(from,to), tangent = unit(v.slice(0,2)), normal = [-tangent[1],tangent[0]];
      const mid = between(from,to,0.5);
      projected.add(from).add(to).add(mid);
      parts[name] = { from,to,mid,r0,r1,z:mid[2],foreshorten:clamp(Math.hypot(v[0],v[1])/(Math.hypot(...v)||1),0.25,1),tangent,normal };
    }
    segment('pelvis',j.pelvis,j.waist,hip*0.92,hip*0.78);
    segment('ribcage',j.waist,between(j.chest,j.neck,0.55),hip*0.78,shoulder*0.96);
    segment('neck',between(j.chest,j.neck,0.52),between(j.neck,j.head,0.35),h*0.19*bulk,h*0.16*bulk);
    segment('head',between(f.crown,f.center,0.45),between(f.center,f.chin,0.78),h*0.42,h*0.28);
    const groups = { pelvis:['pelvis'],ribcage:['ribcage'],neck:['neck'],head:['head'] };
    for (const side of ['l','r']) {
      const seg = (name,a,b,r,t) => segment(side+name,j[side+a],j[side+b],h*r*bulk,h*t*bulk);
      seg('UpperArm','Shoulder','Elbow',0.18,0.115); seg('Forearm','Elbow','Hand',0.13,0.075);
      seg('Thigh','Hip','Knee',0.24,0.145); seg('Shin','Knee','Foot',0.15,0.085);
    }
    for (const [suffix,a,b] of [['Arm','UpperArm','Forearm'],['Leg','Thigh','Shin']]) {
      const z = side => (parts[side+a].z+parts[side+b].z)/2;
      const near = z('l') > z('r') ? 'l':'r', far = near === 'l' ? 'r':'l';
      groups['near'+suffix] = [near+a,near+b]; groups['far'+suffix] = [far+a,far+b];
    }
    // Composite limb descriptors use the same depth as painter ordering, not just the proximal bone.
    for (const [name,segments] of Object.entries(groups)) {
      if (segments.length < 2) continue;
      const a = parts[segments[0]], b = parts[segments[1]];
      segment(name,a.from,b.to,a.r0,b.r1);
      parts[name].z = (a.z+b.z)/2;
    }
    const depth = name => groups[name].reduce((v,k)=>v+parts[k].z,0)/groups[name].length;
    const order = ['farLeg','farArm','pelvis','ribcage','neck','nearLeg','head','nearArm'].sort((a,b)=>depth(a)-depth(b));
    const bbox = bounds([...Object.values(parts).flatMap(p => [[p.from,p.r0],[p.to,p.r1]].flatMap(([q,r])=>[[q[0]-r,q[1]-r],[q[0]+r,q[1]+r]])), f.crown,f.chin]);
    if (spec || !named) {
      anatomyAlerts.push(...state.alerts);
      if (bbox[0]<0 || bbox[1]<0 || bbox[0]+bbox[2]>W || bbox[1]+bbox[3]>H) anatomyAlerts.push(`${id} extends outside the frame`);
    }
    measureAnatomy('head',h); recordAutoPins(id,j);
    function volumes(opts = {}) {
      const targetCtx = ctx;
      const isWash = opts.medium === 'wash';
      const buf = typeof document !== 'undefined' ? document.createElement('canvas') : null;
      if (buf) { buf.width = W; buf.height = H; ctx = buf.getContext('2d'); }
      const subOpts = { ...opts, medium: isWash ? 'gouache' : (opts.medium ?? 'gouache') };
      for (const group of order) {
        if (group === 'ribcage') {
          // Bridge clavicles & deltoids smoothly so arms never float on detached pin-joints
          sweep([j.lShoulder, parts.ribcage.to, j.rShoulder], [h*0.185*bulk, h*0.22*bulk, h*0.185*bulk], { ...subOpts, ink: null });
        }
        for (const name of groups[group]) {
          const p = parts[name], limb = /^([lr])(UpperArm|Forearm|Thigh|Shin)$/.exec(name);
          let shape = name === 'neck' ? name : undefined, chirality = 1;
          if (limb) {
            shape = limb[2][0].toLowerCase()+limb[2].slice(1);
            // Shoulder/hip landmarks already include side, camera and twist.
            const root = /Arm|Forearm/.test(name) ? 'Shoulder' : 'Hip';
            const side = limb[1], other = side === 'l' ? 'r' : 'l';
            const lateral = delta(j[other+root],j[side+root]);
            chirality = Math.sign(lateral[0]*p.normal[0]+lateral[1]*p.normal[1]) || 1;
          }
          sweep([p.from,p.to],[p.r0,p.r1],{ ...subOpts, limb:opts.anatomical === false ? undefined : shape,
            chirality:chirality*(opts.chirality === -1 ? -1 : 1) });
        }
      }
      if (buf) {
        ctx = targetCtx;
        ctx.save(); ctx.globalAlpha *= (opts.opacity ?? (isWash ? 0.82 : 1)); ctx.drawImage(buf, 0, 0); ctx.restore();
      }
    }
    function guide(opts = {}) {
      ctx.save(); ctx.strokeStyle = opts.color ?? '#615f59'; ctx.lineWidth = opts.width ?? 1; ctx.globalAlpha *= opts.opacity ?? 0.48;
      function line(pts,closed = false) { path(pts,closed); ctx.stroke(); }
      function ellipse(p,rx,ry,angle=0) { ctx.beginPath(); ctx.ellipse(p[0],p[1],rx,ry,angle,0,Math.PI*2); ctx.stroke(); }
      for (const [name,p] of Object.entries(parts)) {
        if (!/UpperArm|Forearm|Thigh|Shin/.test(name)) continue;
        for (const sign of [-1,1]) line([plus(p.from.slice(0,2),p.normal,sign*p.r0),plus(p.to.slice(0,2),p.normal,sign*p.r1)]);
        ellipse(p.mid,(p.r0+p.r1)/2,(p.r0+p.r1)/2*Math.max(0.12,Math.sqrt(1-p.foreshorten**2)),Math.atan2(p.normal[1],p.normal[0]));
      }
      ellipse(j.head,h*0.39,h*0.5,radians(f.tilt)); line([f.crown,f.nose,f.chin]); line([f.lEar,...f.eyeLine,f.rEar]);
      ellipse(j.chest,shoulder*0.92,h*0.64); line([j.lShoulder,j.neck,j.rShoulder]);
      const rise = delta(j.pelvis,j.waist); line([j.lHip,j.rHip,plus(j.rHip,rise,1),plus(j.lHip,rise,1)],true);
      ctx.restore();
    }
    return { id, height:state.height, headSize:h, headRadius:h/2, ...j, joints:j, bounds:bbox, order, part:name=>parts[name] ?? parts[groups[name]?.[0]], headFrame, guide, volumes };
  }
  return { mannequin, sweep, drape };
}
