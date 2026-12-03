// Favilla paint engine — living-form organic art primitives & style-agnostic proportion solvers.
// Provides smooth C2 centripetal Catmull-Rom forms, variable-weight calligraphic ink, tapered anatomical tubes,
// true artist clipping masks, soft subsurface airbrush, layered hair/fur/feather tufts, expressive irises,
// and pure-math 3D Loomis head / articulated pose solvers (draws zero pixels unless asked).

  function createOrganic(api) {
    const { W, H, seed, canvas, fill, stroke, dabs, dropShadow, glaze, dirOf, clipTo, outOfBounds } = api;

    // ---------- smooth centripetal Catmull-Rom curve with selective sharp cusps ----------

    function normPt(p) {
      if (Array.isArray(p)) {
        const meta = typeof p[2] === 'object' && p[2] !== null ? p[2] : null;
        return {
          x: Number(p[0] ?? 0),
          y: Number(p[1] ?? 0),
          sharp: !!(meta?.sharp || p[2] === 'sharp'),
          w: typeof p[2] === 'number' ? p[2] : (typeof meta?.w === 'number' ? meta.w : null),
          r: typeof p[2] === 'number' ? p[2] : (typeof meta?.r === 'number' ? meta.r : null),
          rL: typeof p[3] === 'number' ? p[3] : (typeof meta?.rL === 'number' ? meta.rL : null),
        };
      }
      return {
        x: Number(p?.x ?? 0),
        y: Number(p?.y ?? 0),
        sharp: !!p?.sharp,
        w: typeof p?.w === 'number' ? p.w : null,
        r: typeof p?.r === 'number' ? p.r : null,
        rL: typeof p?.rL === 'number' ? p.rL : null,
      };
    }

    /**
     * Evaluate a centripetal Catmull-Rom spline (alpha = 0.5, zero overshoot / zero loops) with optional sharp cusps.
     * Returns dense points [{ x, y, tx, ty, nx, ny, t, corner, w }].
     */
    function sampleOrganic(rawPts, opts = {}) {
      if (!Array.isArray(rawPts) || rawPts.length < 2) return [];
      const closed = opts.closed !== false && rawPts.length >= 3;
      const straight = !!(opts.straight || rawPts.straight);
      const tension = clamp(Number(opts.tension ?? 0.5), 0, 1);
      const stepPx = Math.max(1.2, Number(opts.step ?? 2.4));
      const sharpSet = new Set(Array.isArray(opts.sharp) ? opts.sharp.map(Number) : []);

      // Drop duplicate consecutive points
      const pts = [];
      for (let i = 0; i < rawPts.length; i++) {
        const q = normPt(rawPts[i]);
        if (straight || sharpSet.has(i)) q.sharp = true;
        if (pts.length && Math.hypot(q.x - pts[pts.length - 1].x, q.y - pts[pts.length - 1].y) < 0.25) {
          if (q.sharp) pts[pts.length - 1].sharp = true;
          continue;
        }
        pts.push(q);
      }
      if (closed && pts.length > 2 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 0.25) {
        if (pts[pts.length - 1].sharp) pts[0].sharp = true;
        pts.pop();
      }
      const n = pts.length;
      if (n < 2) return [];

      const getP = (i) => {
        if (closed) return pts[((i % n) + n) % n];
        return pts[clamp(i, 0, n - 1)];
      };

      const crEval = (p0, p1, p2, p3, u) => {
        const d01 = Math.max(1e-4, Math.pow(Math.hypot(p1.x - p0.x, p1.y - p0.y), 0.5));
        const d12 = Math.max(1e-4, Math.pow(Math.hypot(p2.x - p1.x, p2.y - p1.y), 0.5));
        const d23 = Math.max(1e-4, Math.pow(Math.hypot(p3.x - p2.x, p3.y - p2.y), 0.5));
        // Tangents scaled by (1 - tension) with centripetal parameterization
        const k = 1 - tension * 0.45;
        let m1x = k * (((p1.x - p0.x) / d01 - (p2.x - p0.x) / (d01 + d12) + (p2.x - p1.x) / d12) * d12);
        let m1y = k * (((p1.y - p0.y) / d01 - (p2.y - p0.y) / (d01 + d12) + (p2.y - p1.y) / d12) * d12);
        let m2x = k * (((p2.x - p1.x) / d12 - (p3.x - p1.x) / (d12 + d23) + (p3.x - p2.x) / d23) * d12);
        let m2y = k * (((p2.y - p1.y) / d12 - (p3.y - p1.y) / (d12 + d23) + (p3.y - p2.y) / d23) * d12);
        if (p1.sharp) { m1x = (p2.x - p1.x) * 0.65; m1y = (p2.y - p1.y) * 0.65; }
        if (p2.sharp) { m2x = (p2.x - p1.x) * 0.65; m2y = (p2.y - p1.y) * 0.65; }
        const u2 = u * u, u3 = u2 * u;
        const h00 = 2 * u3 - 3 * u2 + 1;
        const h10 = u3 - 2 * u2 + u;
        const h01 = -2 * u3 + 3 * u2;
        const h11 = u3 - u2;
        return [
          h00 * p1.x + h10 * m1x + h01 * p2.x + h11 * m2x,
          h00 * p1.y + h10 * m1y + h01 * p2.y + h11 * m2y,
        ];
      };

      const segCount = closed ? n : n - 1;
      const out = [];
      for (let i = 0; i < segCount; i++) {
        const p0 = getP(i - 1);
        const p1 = getP(i);
        const p2 = getP(i + 1);
        const p3 = getP(i + 2);
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const steps = Math.max(2, Math.min(48, Math.ceil(dist / stepPx)));
        const w1 = p1.w ?? 1, w2 = p2.w ?? 1;
        const isLastSeg = !closed && i === segCount - 1;
        for (let s = 0; s < steps + (isLastSeg ? 1 : 0); s++) {
          const u = s / steps;
          const [x, y] = straight
            ? [p1.x + (p2.x - p1.x) * u, p1.y + (p2.y - p1.y) * u]
            : crEval(p0, p1, p2, p3, u);
          out.push({
            x, y,
            w: w1 + (w2 - w1) * u,
            sharp: (s === 0 && p1.sharp) || (s === steps && p2.sharp),
          });
        }
      }

      // Compute arc-length t, outward normals, and local curvature / occlusion corner factor
      const m = out.length;
      if (m < 2) return [];
      let totalLen = 0;
      const cum = new Float64Array(m);
      for (let i = 1; i < m; i++) {
        totalLen += Math.hypot(out[i].x - out[i - 1].x, out[i].y - out[i - 1].y);
        cum[i] = totalLen;
      }
      if (closed) totalLen += Math.hypot(out[0].x - out[m - 1].x, out[0].y - out[m - 1].y);
      totalLen = Math.max(1e-4, totalLen);

      // Signed area to ensure outward normal always points away from interior for closed shapes
      let area2 = 0;
      if (closed) {
        for (let i = 0; i < m; i++) {
          const a = out[i], b = out[(i + 1) % m];
          area2 += a.x * b.y - b.x * a.y;
        }
      }
      const normSign = closed && area2 > 0 ? -1 : 1;

      for (let i = 0; i < m; i++) {
        const prev = closed ? out[(i - 1 + m) % m] : out[Math.max(0, i - 1)];
        const curr = out[i];
        const next = closed ? out[(i + 1) % m] : out[Math.min(m - 1, i + 1)];
        const dx1 = curr.x - prev.x, dy1 = curr.y - prev.y;
        const dx2 = next.x - curr.x, dy2 = next.y - curr.y;
        let tx = dx1 + dx2, ty = dy1 + dy2;
        const tl = Math.hypot(tx, ty) || 1;
        tx /= tl; ty /= tl;
        // Outward normal
        const nx = -ty * normSign;
        const ny = tx * normSign;
        // Local turn angle -> corner/crevice weight (0 straight .. 1 sharp turn)
        const l1 = Math.hypot(dx1, dy1) || 1;
        const l2 = Math.hypot(dx2, dy2) || 1;
        const dot = clamp((dx1 * dx2 + dy1 * dy2) / (l1 * l2), -1, 1);
        const cross = (dx1 * dy2 - dy1 * dx2) / (l1 * l2);
        const turn = Math.acos(dot) / Math.PI;
        // Concave crevices (cross opposes winding) get stronger ink accent pooling (`溜まり`)
        const concave = closed && (cross * area2 < 0) ? 1.45 : 1.0;
        curr.tx = tx;
        curr.ty = ty;
        curr.nx = nx;
        curr.ny = ny;
        curr.t = cum[i] / totalLen;
        curr.corner = clamp((curr.sharp ? 0.85 : turn * 2.4) * concave, 0, 1);
      }
      return out;
    }

    function polyFromShape(shape, opts = {}) {
      if (!shape) return [];
      if (shape.points && Array.isArray(shape.points) && shape.points.length >= 3 && typeof shape.points[0]?.x === 'number') {
        return shape.points;
      }
      if (Array.isArray(shape) && shape.length >= 3) {
        return sampleOrganic(shape, { closed: true, ...opts });
      }
      if (shape.circle) {
        const [cx, cy, r] = shape.circle.map(Number);
        const n = Math.max(24, Math.min(72, Math.round(r * 1.1)));
        const pts = [];
        for (let i = 0; i < n; i++) {
          const a = (i / n) * Math.PI * 2;
          pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
        }
        return sampleOrganic(pts, { closed: true, step: 3 });
      }
      if (shape.ellipse) {
        const [cx, cy, rx, ry, deg = 0] = shape.ellipse.map(Number);
        const rad = (deg * Math.PI) / 180;
        const ca = Math.cos(rad), sa = Math.sin(rad);
        const n = Math.max(24, Math.min(80, Math.round(Math.max(rx, ry) * 1.2)));
        const pts = [];
        for (let i = 0; i < n; i++) {
          const a = (i / n) * Math.PI * 2;
          const lx = Math.cos(a) * rx, ly = Math.sin(a) * ry;
          pts.push([cx + lx * ca - ly * sa, cy + lx * sa + ly * ca]);
        }
        return sampleOrganic(pts, { closed: true, step: 3 });
      }
      if (shape.tube && Array.isArray(shape.tube)) {
        return buildTubeContour(shape.tube, shape.opts ?? opts);
      }
      return [];
    }

    function traceSamples(cx, samples, closed = true) {
      if (!samples.length) return;
      cx.beginPath();
      cx.moveTo(samples[0].x, samples[0].y);
      for (let i = 1; i < samples.length; i++) cx.lineTo(samples[i].x, samples[i].y);
      if (closed) cx.closePath();
    }

    function boundsOfSamples(samples) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of samples) {
        if (p.x < x0) x0 = p.x;
        if (p.y < y0) y0 = p.y;
        if (p.x > x1) x1 = p.x;
        if (p.y > y1) y1 = p.y;
      }
      return [x0, y0, x1 - x0, y1 - y0];
    }

    // ---------- pressure-tapered variable-weight calligraphic ink (`色トレス` + `強弱`) ----------

    /**
     * Draw a smooth pressure-tapered, light-aware variable-weight ink contour along sampled spline points.
     * Thicker on shadow sides & concave occlusion crevices (`溜まり`), delicate & thin on sunlit edges and tips.
     */
    function drawCalligraphicInk(cx, samples, rawOpts = {}, closed = false) {
      if (!samples || samples.length < 2) return;
      const o = typeof rawOpts === 'string' ? { color: rawOpts } : rawOpts === true ? {} : rawOpts;
      const role = String(o.role ?? '');
      const roleMul = role === 'outer' || role === 'overlap' ? 1.28 : role === 'inner' ? 0.62 : role === 'whisper' ? 0.46 : role === 'hair' ? 0.78 : 1;
      const baseW = Math.max(0.35, Number(o.width ?? o.size ?? 2.0) * roleMul);
      const baseRgb = parseColor(o.color ?? '#282132');
      const opacity = clamp(Number(o.opacity ?? (role === 'whisper' ? 0.66 : role === 'inner' ? 0.80 : 0.92)), 0.05, 1);
      const taper = clamp(Number(o.taper ?? (closed ? 0.0 : 0.82)), 0, 1);
      const taperStart = clamp(Number(o.taperStart ?? taper), 0, 1);
      const taperEnd = clamp(Number(o.taperEnd ?? taper), 0, 1);
      const accents = clamp(Number(o.accents ?? (role === 'outer' || role === 'overlap' ? 1.0 : 0.55)), 0, 1.5);
      const lightFade = clamp(Number(o.lightFade ?? (role === 'whisper' ? 0.65 : role === 'inner' ? 0.44 : (closed ? 0.32 : 0.14))), 0, 0.88);
      const weightVar = clamp(Number(o.weightVar ?? 0.48), 0, 1);
      const lightPt = Array.isArray(o.light) && o.light.length >= 2 ? o.light.map(Number) : null;
      const lightDir = !lightPt ? dirOf(o.light ?? -55, [-0.55, -0.83]) : null;
      const gapLit = clamp(Number(o.gapLit ?? (role === 'whisper' ? 0.28 : 0)), 0, 0.9);
      const autoTrace = clamp(Number(o.autoTrace ?? 0), 0, 0.85);
      const traceCol = o.traceColor ? parseColor(o.traceColor) : null;
      const colorTrace = o.colorTrace === false ? 0 : clamp(Number(o.colorTrace ?? (role === 'whisper' ? 0.86 : role === 'inner' ? 0.76 : 0.66)), 0, 0.96);
      const tooth = clamp(Number(o.tooth ?? 0.35), 0, 1);
      const sketch = clamp(Number(o.sketch ?? (role === 'whisper' ? 0.14 : 0.22)), 0, 1);

      // True pixel-sampling `色トレス` (Clip Studio Paint lineart-tint physics): read actual painted pixels beside the contour!
      let underData = null, ux0 = 0, uy0 = 0, uw = 0, uh = 0;
      if (colorTrace > 0.02 && cx.canvas && cx.canvas.width > 0 && cx.canvas.height > 0) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i < samples.length; i++) {
          const p = samples[i];
          if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x; if (p.y > maxY) maxY = p.y;
        }
        const pad = Math.ceil(baseW + 8);
        ux0 = clamp(Math.floor(minX) - pad, 0, cx.canvas.width - 1);
        uy0 = clamp(Math.floor(minY) - pad, 0, cx.canvas.height - 1);
        const ux1 = clamp(Math.ceil(maxX) + pad, ux0 + 1, cx.canvas.width);
        const uy1 = clamp(Math.ceil(maxY) + pad, uy0 + 1, cx.canvas.height);
        uw = ux1 - ux0; uh = uy1 - uy0;
        if (uw > 0 && uh > 0) {
          try { underData = cx.getImageData(ux0, uy0, uw, uh).data; } catch {}
        }
      }
      const samplePaint = (px, py, nx, ny) => {
        if (!underData) return null;
        let rS = 0, gS = 0, bS = 0, wS = 0;
        for (const d of [3.5, -3.5, 6.5, -6.5]) {
          const sx = Math.round(px + nx * d) - ux0;
          const sy = Math.round(py + ny * d) - uy0;
          if (sx < 0 || sy < 0 || sx >= uw || sy >= uh) continue;
          const k = (sy * uw + sx) * 4;
          const al = underData[k + 3] / 255;
          if (al < 0.25) continue;
          // Prefer chromatic painted fills over near-white canvas margins
          const r = underData[k], g = underData[k + 1], b = underData[k + 2];
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
          const wt = al * (lum > 0.96 && sat < 8 ? 0.12 : (1 + sat / 140));
          rS += r * wt; gS += g * wt; bS += b * wt; wS += wt;
        }
        return wS > 0.2 ? [rS / wS, gS / wS, bS / wS] : null;
      };

      // Subtle seeded organic hand-pressure undulation & analog nib tooth (kills sterile SVG vector look!)
      const nInk = noise2(seed * 73 + Math.round(samples[0].x * 3 + samples[0].y * 7));
      const nTooth = noise2(seed * 191 + 17);
      const m = samples.length;
      const hw = new Float32Array(m);
      const alphas = new Float32Array(m);

      for (let i = 0; i < m; i++) {
        const p = samples[i];
        // Light alignment: +1 facing light (thin/delicate), -1 facing shadow (thick/strong)
        let lx, ly;
        if (lightPt) {
          const dx = lightPt[0] - p.x, dy = lightPt[1] - p.y;
          const d = Math.hypot(dx, dy) || 1;
          lx = dx / d; ly = dy / d;
        } else {
          lx = lightDir[0]; ly = lightDir[1];
        }
        const ndl = p.nx * lx + p.ny * ly;
        // Shadow side thicker, sunlit side thinner
        let wMul = (1 - ndl * weightVar * 0.58);
        // Bottom/gravity bias for natural anime grounding weight
        wMul *= 1 + clamp(p.ny, -0.4, 1) * 0.18 * weightVar;
        // Occlusion crevice & sharp-notch accent (`溜まり` ink pooling at V-notches & corners!)
        wMul += (p.corner || 0) * accents * 0.78;
        // Endpoint tapering for open strokes
        if (!closed) {
          const t = p.t;
          if (taperStart > 0 && t < 0.28) {
            const k = smooth(0, 0.28, t);
            wMul *= (1 - taperStart * 0.88) + taperStart * 0.88 * Math.pow(k, 0.72);
          }
          if (taperEnd > 0 && t > 0.72) {
            const k = smooth(1, 0.72, t);
            wMul *= (1 - taperEnd * 0.90) + taperEnd * 0.90 * Math.pow(k, 0.72);
          }
        }
        // Per-point custom pressure weight
        if (typeof p.w === 'number' && p.w > 0) wMul *= p.w;
        // Gentle hand-pressure rhythm + micro paper tooth along the G-pen/pencil nib
        const hand = 0.86 + nInk(p.x * 0.032, p.y * 0.032) * 0.28;
        const grit = 1 + (nTooth(p.x * 0.28, p.y * 0.28) - 0.5) * 0.26 * tooth;
        wMul *= hand * grit;
        hw[i] = Math.max(0.16, baseW * 0.5 * wMul);
        let al = opacity * (1 - clamp(ndl, 0, 1) * lightFade) * (1 - tooth * 0.14 * (1 - nTooth(p.x * 0.22 + 9, p.y * 0.22 - 4)));
        if (gapLit > 0 && ndl > 1 - gapLit * 0.85) {
          al *= smooth(1, 1 - gapLit * 0.85, ndl);
        }
        alphas[i] = clamp(al, 0, 1);
      }

      // Render smooth variable-width quad ribbon segments (eliminates polygon self-intersection at tight corners!)
      cx.save();
      cx.lineCap = 'round';
      cx.lineJoin = 'round';
      const segs = closed ? m : m - 1;
      for (let i = 0; i < segs; i++) {
        const j = (i + 1) % m;
        const a = samples[i], b = samples[j];
        const segAlpha = (alphas[i] + alphas[j]) * 0.5;
        if (segAlpha < 0.025) continue;
        let rgb = baseRgb;
        if (traceCol && autoTrace > 0) {
          rgb = mixRgb(baseRgb, traceCol, autoTrace * 0.65);
        }
        if (underData && colorTrace > 0.02) {
          const loc = samplePaint((a.x + b.x) * 0.5, (a.y + b.y) * 0.5, a.nx, a.ny);
          if (loc) {
            // True pro `色トレス`: amplify local paint chroma BEFORE darkening so pastel skin/hair/wings shift cleanly in hue (`inkL/n ≈ 0.52-0.72` on lit rims, deep `溜まり` in crevices!)
            const lum = (0.2126 * loc[0] + 0.7152 * loc[1] + 0.0722 * loc[2]) / 255;
            const cornerPool = clamp((a.corner || 0) * 0.70, 0, 0.82);
            const litBias = clamp((1 - alphas[i] / Math.max(0.1, opacity)) * 1.25, 0, 1);
            const darken = clamp(0.44 + litBias * 0.28 + lum * 0.08 - cornerPool * 0.20, 0.24, 0.76);
            const avg = (loc[0] + loc[1] + loc[2]) / 3;
            const satBoost = lum > 0.72 ? 2.15 : 1.58;
            const traced = [
              clamp((avg + (loc[0] - avg) * satBoost) * darken, 10, 238),
              clamp((avg + (loc[1] - avg) * satBoost) * darken, 10, 238),
              clamp((avg + (loc[2] - avg) * satBoost) * darken, 14, 242),
            ];
            const mixK = clamp(colorTrace * (0.58 + lum * 0.38) * (1 - cornerPool * 0.42), 0.18, 0.94);
            rgb = mixRgb(rgb, traced, mixK);
          }
        }
        // Subtle warm/cool ink shift along the nib so lineart feels painted rather than sterile vector black
        const drift = (nInk(a.x * 0.05 + 11, a.y * 0.05 - 7) - 0.5) * 16;
        const inkRgb = [clamp(rgb[0] + drift, 0, 255), clamp(rgb[1] + drift * 0.6, 0, 255), clamp(rgb[2] - drift * 0.4, 0, 255)];
        const wa = hw[i], wb = hw[j];
        // Soft watercolor/ink bleed halo (`にじみ`) under thicker shadow-side segments for organic illustration touch
        if (tooth > 0.15 && wa > 0.7) {
          cx.fillStyle = rgbCss(inkRgb, segAlpha * 0.18 * tooth);
          cx.beginPath();
          cx.moveTo(a.x + a.nx * wa * 1.55, a.y + a.ny * wa * 1.55);
          cx.lineTo(b.x + b.nx * wb * 1.55, b.y + b.ny * wb * 1.55);
          cx.lineTo(b.x - b.nx * wb * 1.55, b.y - b.ny * wb * 1.55);
          cx.lineTo(a.x - a.nx * wa * 1.55, a.y - a.ny * wa * 1.55);
          cx.closePath();
          cx.fill();
        }
        cx.fillStyle = rgbCss(inkRgb, segAlpha);
        cx.beginPath();
        cx.moveTo(a.x + a.nx * wa, a.y + a.ny * wa);
        cx.lineTo(b.x + b.nx * wb, b.y + b.ny * wb);
        cx.lineTo(b.x - b.nx * wb, b.y - b.ny * wb);
        cx.lineTo(a.x - a.nx * wa, a.y - a.ny * wa);
        cx.closePath();
        cx.fill();
        if (wa > 0.72) {
          cx.beginPath();
          cx.arc(a.x, a.y, wa * 0.96, 0, Math.PI * 2);
          cx.fill();
        }
      }

      // Delicate translucent hand-drawn secondary sketch line (`重ね線`) on curves & corners — instant anime illustration warmth!
      if (sketch > 0.04 && m >= 6) {
        cx.strokeStyle = rgbCss(baseRgb, opacity * 0.24 * sketch);
        cx.lineWidth = Math.max(0.45, baseW * 0.34);
        cx.beginPath();
        let drawing = false;
        for (let i = 0; i < m; i++) {
          const p = samples[i];
          const gate = nInk(p.x * 0.045 + 3.1, p.y * 0.045 - 8.4) + p.corner * 0.45;
          if (gate > 0.52) {
            const off = (nInk(p.x * 0.06 - 5, p.y * 0.06 + 2) - 0.5) * baseW * 1.45;
            const sx = p.x + p.nx * off, sy = p.y + p.ny * off;
            if (!drawing) { cx.moveTo(sx, sy); drawing = true; }
            else cx.lineTo(sx, sy);
          } else {
            drawing = false;
          }
        }
        cx.stroke();
      }
      cx.restore();
    }

    /** Standalone smooth variable-weight calligraphic ink curve (`s.ink(points, opts)`). */
    function ink(layer, rawPts, opts = {}) {
      const closed = !!opts.closed;
      const straight = !!(opts.straight || rawPts?.straight);
      const samples = sampleOrganic(rawPts, { closed, straight, tension: opts.tension ?? 0.5, sharp: opts.sharp, step: opts.step ?? 2.0 });
      if (samples.length < 2) return { points: samples };
      const cx = layer.getContext('2d');
      drawCalligraphicInk(cx, samples, opts, closed);
      return { points: samples, bounds: boundsOfSamples(samples) };
    }

    // ---------- soft airbrush / subsurface blush (`s.airbrush` / `s.blush`) ----------

    function airbrush(layer, target, opts = {}) {
      if (!target) return;
      const rgb = parseColor(opts.color ?? '#f5a9bc');
      const opacity = clamp(Number(opts.opacity ?? 0.42), 0.01, 1);
      const softness = clamp(Number(opts.softness ?? 0.85), 0.1, 1);
      const blend = BLENDS_IN[opts.blend ?? 'normal'] ?? 'source-over';
      const cx = layer.getContext('2d');

      const paintElliptical = (x, y, rx, ry, angRad, al) => {
        if (rx < 0.5 || ry < 0.5 || al < 0.004) return;
        cx.save();
        cx.translate(x, y);
        if (angRad) cx.rotate(angRad);
        cx.scale(rx, ry);
        const g = cx.createRadialGradient(0, 0, 0, 0, 0, 1);
        const midStop = clamp(0.18 + (1 - softness) * 0.55, 0.1, 0.82);
        g.addColorStop(0, rgbCss(rgb, al));
        g.addColorStop(midStop, rgbCss(rgb, al * 0.52));
        g.addColorStop(0.76, rgbCss(rgb, al * 0.14));
        g.addColorStop(1, rgbCss(rgb, 0));
        cx.fillStyle = g;
        cx.beginPath();
        cx.arc(0, 0, 1, 0, Math.PI * 2);
        cx.fill();
        cx.restore();
      };

      cx.save();
      cx.globalCompositeOperation = blend;

      // Case 1: Directional sweep { from: [x0,y0], to: [x1,y1] }
      if (!Array.isArray(target) && target.from && target.to) {
        const [x0, y0] = target.from.map(Number);
        const [x1, y1] = target.to.map(Number);
        const g = cx.createLinearGradient(x0, y0, x1, y1);
        g.addColorStop(0, rgbCss(rgb, opacity));
        g.addColorStop(clamp(softness * 0.65, 0.15, 0.85), rgbCss(rgb, opacity * 0.42));
        g.addColorStop(1, rgbCss(rgb, 0));
        cx.fillStyle = g;
        cx.fillRect(0, 0, W, H);
        cx.restore();
        return;
      }

      // Case 2: Curve stroke airbrush [[x0,y0], [x1,y1], ...]
      if (Array.isArray(target) && Array.isArray(target[0])) {
        const rad = Math.max(2, Number(opts.radius ?? opts.size ?? 20));
        const samples = sampleOrganic(target, { closed: !!opts.closed, step: Math.max(2, rad * 0.22) });
        const n = samples.length;
        // Render to isolated offscreen canvas so overlapping dabs don't stack beyond target opacity
        const buf = canvas(W, H);
        const bx = buf.getContext('2d');
        const perDab = clamp(0.28 + (1 - softness) * 0.25, 0.12, 0.55);
        for (let i = 0; i < n; i++) {
          const p = samples[i];
          const t = p.t;
          let rMul = 1;
          if (opts.taper !== false && !opts.closed) {
            rMul = 0.35 + 0.65 * Math.sin(clamp(t, 0, 1) * Math.PI);
          }
          const rr = rad * rMul * (typeof p.w === 'number' ? p.w : 1);
          const g = bx.createRadialGradient(p.x, p.y, 0, p.x, p.y, rr);
          g.addColorStop(0, rgbCss(rgb, perDab));
          g.addColorStop(0.5, rgbCss(rgb, perDab * 0.42));
          g.addColorStop(1, rgbCss(rgb, 0));
          bx.fillStyle = g;
          bx.beginPath();
          bx.arc(p.x, p.y, rr, 0, Math.PI * 2);
          bx.fill();
        }
        cx.globalAlpha = opacity;
        cx.drawImage(buf, 0, 0);
        cx.restore();
        return;
      }

      // Case 3: Point [cx, cy] or ellipse [cx, cy, rx, ry, angle?]
      const arr = Array.isArray(target) ? target.map(Number) : [Number(target.x ?? 0), Number(target.y ?? 0)];
      const rOpt = opts.radius ?? opts.size;
      const rx = arr.length >= 3 ? arr[2] : (Array.isArray(rOpt) ? Number(rOpt[0]) : Number(rOpt ?? 36));
      const ry = arr.length >= 4 ? arr[3] : (Array.isArray(rOpt) ? Number(rOpt[1] ?? rOpt[0]) : rx);
      const ang = ((arr.length >= 5 ? arr[4] : Number(opts.angle ?? 0)) * Math.PI) / 180;
      paintElliptical(arr[0], arr[1], rx, ry, ang, opacity);
      cx.restore();
    }

    // ---------- smooth organic silhouette (`s.organic`) ----------

    function organic(layer, rawPts, opts = {}) {
      const closed = opts.closed !== false;
      const samples = Array.isArray(rawPts)
        ? sampleOrganic(rawPts, { closed, tension: opts.tension ?? 0.5, sharp: opts.sharp, step: opts.step ?? 2.2 })
        : polyFromShape(rawPts, opts);
      if (samples.length < 2) return { points: samples, bounds: [0, 0, 0, 0] };

      const poly = samples.map((p) => [p.x, p.y]);
      const bounds = boundsOfSamples(samples);

      if (closed && opts.fill !== false && (opts.color !== undefined || opts.to !== undefined || opts.stops !== undefined || opts.material !== undefined)) {
        fill(layer, {
          ...opts,
          region: poly,
          fill: typeof opts.fill === 'string' ? opts.fill : 'flat',
          color: opts.color ?? '#f5e8e6',
          mura: opts.mura ?? 0.14,
          outline: undefined,
        });
      }

      // Optional built-in clipped soft shade / blush / rim convenience inside the organic form
      if (closed && (opts.shade || opts.blush)) {
        const buf = canvas(W, H);
        const bx = buf.getContext('2d');
        traceSamples(bx, samples, true);
        bx.clip();
        if (opts.shade) {
          const sh = typeof opts.shade === 'string' ? { color: opts.shade } : opts.shade;
          const ld = dirOf(sh.light ?? opts.light ?? -55, [-0.55, -0.83]);
          const [x0, y0, bw, bh] = bounds;
          const cx0 = x0 + bw * 0.5, cy0 = y0 + bh * 0.5;
          const rad = Math.hypot(bw, bh) * 0.55;
          airbrush(buf, {
            from: [cx0 - ld[0] * rad, cy0 - ld[1] * rad],
            to: [cx0 + ld[0] * rad * 0.45, cy0 + ld[1] * rad * 0.45],
          }, {
            color: sh.color ?? '#9b96b8',
            opacity: sh.opacity ?? 0.34,
            softness: sh.softness ?? 0.78,
            blend: sh.blend ?? 'multiply',
          });
        }
        if (opts.blush) {
          const bl = Array.isArray(opts.blush) ? opts.blush : [opts.blush];
          for (const b of bl) {
            airbrush(buf, b.at ?? [bounds[0] + bounds[2] * 0.5, bounds[1] + bounds[3] * 0.55], {
              color: b.color ?? '#f6adc0',
              radius: b.radius ?? [bounds[2] * 0.22, bounds[3] * 0.16],
              opacity: b.opacity ?? 0.45,
              softness: b.softness ?? 0.85,
            });
          }
        }
        layer.getContext('2d').drawImage(buf, 0, 0);
      }

      if (opts.outline) {
        const baseCol = opts.color ? parseColor(opts.color) : null;
        const oObj = typeof opts.outline === 'string'
          ? { color: opts.outline }
          : opts.outline === true ? {} : { ...opts.outline };
        if (baseCol && oObj.traceColor === undefined) oObj.traceColor = opts.color;
        if (opts.light !== undefined && oObj.light === undefined) oObj.light = opts.light;
        drawCalligraphicInk(layer.getContext('2d'), samples, oObj, closed);
      }

      return { points: samples, poly, bounds };
    }

    // ---------- variable-radius anatomical tube / limb sculptor (`s.tube` / `s.limb`) ----------

    /** Build left/right rails and outward cap arcs around a variable-radius joint spine. */
    function buildTubeSides(rawSpine, opts = {}) {
      if (!Array.isArray(rawSpine) || rawSpine.length < 2) return null;
      const rDefault0 = Number(opts.r0 ?? opts.r ?? opts.radius ?? 14);
      const rDefault1 = Number(opts.r1 ?? opts.r ?? opts.radius ?? rDefault0 * 0.75);
      const bulge = Number(opts.bulge ?? 0);
      const nIn = rawSpine.length;
      const spinePts = rawSpine.map((p, i) => {
        const q = normPt(p);
        const f = i / Math.max(1, nIn - 1);
        const rBase = q.r ?? (rDefault0 + (rDefault1 - rDefault0) * f + bulge * Math.sin(f * Math.PI));
        return {
          x: q.x, y: q.y,
          rL: Math.max(0.4, q.rL ?? rBase),
          rR: Math.max(0.4, rBase),
          sharp: q.sharp,
        };
      });

      const spine = sampleOrganic(spinePts.map((p) => [p.x, p.y, p.sharp ? { sharp: true } : {}]), {
        closed: false,
        tension: opts.tension ?? 0.5,
        step: opts.step ?? 2.4,
      });
      if (spine.length < 2) return null;

      const inCum = [0];
      for (let i = 1; i < nIn; i++) {
        inCum.push(inCum[i - 1] + Math.hypot(spinePts[i].x - spinePts[i - 1].x, spinePts[i].y - spinePts[i - 1].y));
      }
      const inTot = Math.max(1e-4, inCum[nIn - 1]);
      const inT = inCum.map((v) => v / inTot);

      const sampleRadius = (t, key) => {
        if (t <= 0) return spinePts[0][key];
        if (t >= 1) return spinePts[nIn - 1][key];
        let k = 0;
        while (k < nIn - 2 && inT[k + 1] < t) k++;
        const span = Math.max(1e-4, inT[k + 1] - inT[k]);
        const u = clamp((t - inT[k]) / span, 0, 1);
        const su = u * u * (3 - 2 * u);
        return spinePts[k][key] + (spinePts[k + 1][key] - spinePts[k][key]) * su;
      };

      const left = [], right = [];
      const m = spine.length;
      for (let i = 0; i < m; i++) {
        const p = spine[i];
        const rL = sampleRadius(p.t, 'rL');
        const rR = sampleRadius(p.t, 'rR');
        left.push([p.x + p.nx * rL, p.y + p.ny * rL]);
        right.push([p.x - p.nx * rR, p.y - p.ny * rR]);
      }

      const cap0 = opts.cap0 ?? 'round';
      const cap1 = opts.cap1 ?? 'round';
      const cap0Pts = [], cap1Pts = [];

      const s0 = spine[0];
      const r0 = (sampleRadius(0, 'rL') + sampleRadius(0, 'rR')) * 0.5;
      if (cap0 === 'round' && r0 > 1.2) {
        for (let k = 1; k <= 5; k++) {
          const th = (k / 6) * Math.PI;
          const c = Math.cos(th), sn = Math.sin(th);
          cap0Pts.push([s0.x + (-s0.nx * c - s0.tx * sn) * r0, s0.y + (-s0.ny * c - s0.ty * sn) * r0]);
        }
      } else if (cap0 === 'point') {
        cap0Pts.push([s0.x - s0.tx * r0 * 1.15, s0.y - s0.ty * r0 * 1.15, { sharp: true }]);
      }

      const s1 = spine[m - 1];
      const r1 = (sampleRadius(1, 'rL') + sampleRadius(1, 'rR')) * 0.5;
      if (cap1 === 'round' && r1 > 1.2) {
        for (let k = 1; k <= 5; k++) {
          const th = (k / 6) * Math.PI;
          const c = Math.cos(th), sn = Math.sin(th);
          cap1Pts.push([s1.x + (s1.nx * c + s1.tx * sn) * r1, s1.y + (s1.ny * c + s1.ty * sn) * r1]);
        }
      } else if (cap1 === 'point') {
        cap1Pts.push([s1.x + s1.tx * r1 * 1.25, s1.y + s1.ty * r1 * 1.25, { sharp: true }]);
      }

      return { left, right, cap0Pts, cap1Pts };
    }

    /** Build a smooth closed organic boundary polygon around a variable-radius joint spine. */
    function buildTubeContour(rawSpine, opts = {}) {
      const sides = buildTubeSides(rawSpine, opts);
      if (!sides) return [];
      const ring = [...sides.cap0Pts, ...sides.left, ...sides.cap1Pts, ...sides.right.slice().reverse()];
      return sampleOrganic(ring, { closed: true, tension: 0.45, step: opts.step ?? 2.2 });
    }

    function tube(layer, rawSpine, opts = {}) {
      const samples = buildTubeContour(rawSpine, opts);
      if (samples.length < 3) return { points: [], bounds: [0, 0, 0, 0] };
      const poly = samples.map((p) => [p.x, p.y]);
      const bounds = boundsOfSamples(samples);

      // Base fill
      if (opts.fill !== false) {
        fill(layer, {
          ...opts,
          region: poly,
          fill: typeof opts.fill === 'string' ? opts.fill : 'flat',
          color: opts.color ?? '#ebd8d4',
          mura: opts.mura ?? 0.14,
          outline: undefined,
        });
      }

      // Automatic cylindrical anime shading (shadow on away-from-light side + thin sunlit rim)
      if (opts.shade !== false && (opts.shadow || opts.shade || opts.rim)) {
        const ld = dirOf(opts.light ?? -55, [-0.55, -0.83]);
        const shCol = opts.shadow ?? (typeof opts.shade === 'string' ? opts.shade : null);
        const buf = canvas(W, H);
        const bx = buf.getContext('2d');
        traceSamples(bx, samples, true);
        bx.clip();

        if (shCol) {
          // Shift silhouette slightly toward light & subtract, creating a crisp crescent core shadow along the dark edge
          const shStr = clamp(Number(opts.shadowStrength ?? 0.46), 0.05, 1);
          const shWidth = Number(opts.shadowWidth ?? Math.max(4, Math.min(bounds[2], bounds[3]) * 0.28));
          const maskC = canvas(W, H);
          const mx = maskC.getContext('2d');
          mx.fillStyle = rgbCss(parseColor(shCol), shStr);
          traceSamples(mx, samples, true);
          mx.fill();
          mx.globalCompositeOperation = 'destination-out';
          mx.save();
          mx.translate(ld[0] * shWidth, ld[1] * shWidth);
          traceSamples(mx, samples, true);
          mx.fill();
          mx.restore();
          const shBlur = Number(opts.shadowSoft ?? 2.5);
          bx.save();
          bx.globalCompositeOperation = BLENDS_IN[opts.shadowBlend ?? 'multiply'] ?? 'multiply';
          if (shBlur > 0.4) bx.drawImage(blurClamped(maskC, shBlur), 0, 0);
          else bx.drawImage(maskC, 0, 0);
          bx.restore();
        }

        if (opts.rim) {
          const rimO = typeof opts.rim === 'string' ? { color: opts.rim } : opts.rim === true ? {} : opts.rim;
          const rimCol = parseColor(rimO.color ?? '#fff8ee');
          const rimW = Number(rimO.width ?? 2.6);
          const rimC = canvas(W, H);
          const rx = rimC.getContext('2d');
          rx.fillStyle = rgbCss(rimCol, clamp(Number(rimO.strength ?? 0.72), 0.05, 1));
          traceSamples(rx, samples, true);
          rx.fill();
          rx.globalCompositeOperation = 'destination-out';
          rx.save();
          rx.translate(-ld[0] * rimW, -ld[1] * rimW);
          traceSamples(rx, samples, true);
          rx.fill();
          rx.restore();
          bx.save();
          bx.globalCompositeOperation = 'screen';
          bx.drawImage(rimC, 0, 0);
          bx.restore();
        }

        layer.getContext('2d').drawImage(buf, 0, 0);
      }

      // Optional subtle anatomical bend crease ticks on inner joint bends
      if (opts.creases && rawSpine.length >= 3) {
        const cCol = typeof opts.creases === 'string' ? opts.creases : (typeof opts.outline === 'string' ? opts.outline : '#34283b');
        const cx = layer.getContext('2d');
        for (let i = 1; i < rawSpine.length - 1; i++) {
          const a = normPt(rawSpine[i - 1]), b = normPt(rawSpine[i]), c = normPt(rawSpine[i + 1]);
          const v1x = a.x - b.x, v1y = a.y - b.y;
          const v2x = c.x - b.x, v2y = c.y - b.y;
          const l1 = Math.hypot(v1x, v1y) || 1, l2 = Math.hypot(v2x, v2y) || 1;
          const dot = clamp((v1x * v2x + v1y * v2y) / (l1 * l2), -1, 1);
          if (dot > -0.78) {
            // Bisector points toward the concave inner fold
            let bx = v1x / l1 + v2x / l2, by = v1y / l1 + v2y / l2;
            const bl = Math.hypot(bx, by) || 1;
            bx /= bl; by /= bl;
            const rr = b.r ?? Number(opts.r ?? opts.r0 ?? 12);
            const pA = [b.x + bx * rr * 0.92, b.y + by * rr * 0.92];
            const pB = [b.x + bx * rr * 0.25 - by * rr * 0.16, b.y + by * rr * 0.25 + bx * rr * 0.16];
            const creasePts = sampleOrganic([pA, pB], { closed: false, step: 1.8 });
            drawCalligraphicInk(cx, creasePts, { color: cCol, width: Math.max(1.0, rr * 0.11), taper: 0.9, opacity: 0.65 }, false);
          }
        }
      }

      if (opts.outline) {
        const oObj = typeof opts.outline === 'string'
          ? { color: opts.outline }
          : opts.outline === true ? {} : { ...opts.outline };
        if (opts.color && oObj.traceColor === undefined) oObj.traceColor = opts.color;
        if (opts.light !== undefined && oObj.light === undefined) oObj.light = opts.light;
        const mergeStart = !!opts.mergeStart;
        const mergeEnd = !!opts.mergeEnd;
        if (mergeStart || mergeEnd) {
          // Omit start/end cap outline so limb rails taper seamlessly into torso/joints (ZERO puppet joint circles!)
          const lx = layer.getContext('2d');
          const rStart = mergeStart ? 0.08 : 0;
          const rEnd = mergeEnd ? 0.08 : 0;
          const spineInfo = buildTubeSides(rawSpine, opts);
          if (spineInfo) {
            const drawRail = (pts) => {
              const sRail = sampleOrganic(pts, { closed: false, tension: 0.46, step: opts.step ?? 2.2 });
              if (sRail.length >= 2) {
                drawCalligraphicInk(lx, sRail, {
                  ...oObj,
                  taperStart: mergeStart ? 0.96 : (oObj.taperStart ?? 0),
                  taperEnd: mergeEnd ? 0.96 : (oObj.taperEnd ?? 0),
                }, false);
              }
            };
            if (mergeStart && !mergeEnd) {
              // Single open U-contour from right-root -> end-cap -> left-root
              const uPts = [...spineInfo.left, ...spineInfo.cap1Pts, ...spineInfo.right.slice().reverse()];
              drawRail(uPts);
            } else if (!mergeStart && mergeEnd) {
              const uPts = [...spineInfo.right.slice().reverse(), ...spineInfo.cap0Pts, ...spineInfo.left];
              drawRail(uPts);
            } else {
              // Both ends merged: draw left and right rails separately
              drawRail(spineInfo.left);
              drawRail(spineInfo.right);
            }
          }
          void rStart; void rEnd;
        } else {
          drawCalligraphicInk(layer.getContext('2d'), samples, oObj, true);
        }
      }

      return { points: samples, poly, bounds };
    }

    // ---------- true artist clipping mask (`s.clip`) ----------

    /**
     * Paint arbitrary Studio operations strictly clipped inside a smooth organic silhouette (`クリッピング`),
     * optionally filling the base silhouette first and drawing crisp variable-weight ink cleanly ON TOP afterwards.
     */
    function clip(layer, shape, fn, opts = {}, makeSubStudio) {
      const samples = polyFromShape(shape, opts);
      if (samples.length < 3) return { points: [], bounds: [0, 0, 0, 0] };
      const poly = samples.map((p) => [p.x, p.y]);
      const bounds = boundsOfSamples(samples);

      const work = canvas(W, H);
      if (opts.color !== undefined || opts.to !== undefined || opts.stops !== undefined || opts.material !== undefined) {
        fill(work, {
          ...opts,
          region: poly,
          fill: typeof opts.fill === 'string' ? opts.fill : 'flat',
          color: opts.color ?? '#ffffff',
          mura: opts.mura ?? 0.12,
          outline: undefined,
        });
      }

      if (typeof fn === 'function') {
        const subStudio = makeSubStudio(work);
        fn(subStudio, subStudio.ctx, { points: samples, poly, bounds });
        if (typeof subStudio.flush === 'function') subStudio.flush();
      }

      // Pixel-exact anti-aliased clipping mask (`destination-in`)
      const mask = canvas(W, H);
      const mx = mask.getContext('2d');
      mx.fillStyle = '#000';
      traceSamples(mx, samples, true);
      mx.fill();

      const wx = work.getContext('2d');
      wx.globalCompositeOperation = 'destination-in';
      wx.drawImage(mask, 0, 0);
      wx.globalCompositeOperation = 'source-over';

      const lx = layer.getContext('2d');
      lx.save();
      if (opts.opacity !== undefined) lx.globalAlpha = clamp(Number(opts.opacity), 0, 1);
      if (opts.blend) lx.globalCompositeOperation = BLENDS_IN[opts.blend] ?? 'source-over';
      lx.drawImage(work, 0, 0);
      lx.restore();

      // Optional crisp variable-weight contour cleanly ON TOP of clipped shading (never erased by inner paint!)
      if (opts.outline) {
        const oObj = typeof opts.outline === 'string'
          ? { color: opts.outline }
          : opts.outline === true ? {} : { ...opts.outline };
        if (opts.color && oObj.traceColor === undefined) oObj.traceColor = opts.color;
        if (opts.light !== undefined && oObj.light === undefined) oObj.light = opts.light;
        drawCalligraphicInk(lx, samples, oObj, true);
      }

      return { points: samples, poly, bounds };
    }


    // ---------- subpixel Marching Squares outer contour tracer + seamless silhouette union (`s.sculpt`) ----------

    const MS_SEGS = [
      [],
      [[3, 2]],
      [[2, 1]],
      [[3, 1]],
      [[1, 0]],
      [[1, 0], [3, 2]],
      [[2, 0]],
      [[3, 0]],
      [[0, 3]],
      [[0, 2]],
      [[0, 3], [2, 1]],
      [[0, 1]],
      [[1, 3]],
      [[1, 2]],
      [[2, 3]],
      [],
    ];

    /** Extract smooth closed outer contour loops from an antialiased alpha mask canvas via subpixel Marching Squares. */
    function traceMaskContours(maskCanvas, bx0, by0, bx1, by1, step = 1) {
      if (!Number.isFinite(bx0) || !Number.isFinite(by0) || !Number.isFinite(bx1) || !Number.isFinite(by1)) return [];
      const x0 = clamp(Math.floor(bx0) - 2, 0, W - 2);
      const y0 = clamp(Math.floor(by0) - 2, 0, H - 2);
      const x1 = clamp(Math.ceil(bx1) + 2, x0 + 2, W);
      const y1 = clamp(Math.ceil(by1) + 2, y0 + 2, H);
      const rw = x1 - x0, rh = y1 - y0;
      if (rw < 3 || rh < 3) return [];
      const data = maskCanvas.getContext('2d').getImageData(x0, y0, rw, rh).data;
      const aAt = (px, py) => data[(py * rw + px) * 4 + 3];
      const T = 128;

      const nextMap = new Map();
      const edgePt = (cx, cy, e, tl, tr, br, bl) => {
        const lerp = (u, v) => (Math.abs(v - u) < 1e-4 ? 0.5 : clamp((T - u) / (v - u), 0.02, 0.98));
        if (e === 0) return [x0 + cx + lerp(tl, tr) * step, y0 + cy];
        if (e === 1) return [x0 + cx + step, y0 + cy + lerp(tr, br) * step];
        if (e === 2) return [x0 + cx + lerp(bl, br) * step, y0 + cy + step];
        return [x0 + cx, y0 + cy + lerp(tl, bl) * step];
      };
      const edgeKey = (cx, cy, e) => {
        // Unique integer key for shared cell edge midpoint
        if (e === 0) return (cy * 2) * 100000 + (cx * 2 + 1);
        if (e === 2) return ((cy + step) * 2) * 100000 + (cx * 2 + 1);
        if (e === 3) return (cy * 2 + 1) * 100000 + (cx * 2);
        return (cy * 2 + 1) * 100000 + ((cx + step) * 2);
      };

      for (let cy = 0; cy < rh - step; cy += step) {
        for (let cx = 0; cx < rw - step; cx += step) {
          const tl = aAt(cx, cy), tr = aAt(cx + step, cy);
          const br = aAt(cx + step, cy + step), bl = aAt(cx, cy + step);
          const code = (tl >= T ? 8 : 0) | (tr >= T ? 4 : 0) | (br >= T ? 2 : 0) | (bl >= T ? 1 : 0);
          const segs = MS_SEGS[code];
          if (!segs.length) continue;
          for (const [eA, eB] of segs) {
            const kA = edgeKey(cx, cy, eA);
            const kB = edgeKey(cx, cy, eB);
            nextMap.set(kA, { next: kB, pt: edgePt(cx, cy, eA, tl, tr, br, bl) });
          }
        }
      }

      const hasPred = new Set();
      for (const node of nextMap.values()) {
        if (nextMap.has(node.next)) hasPred.add(node.next);
      }
      const orderedStarts = [];
      for (const k of nextMap.keys()) if (!hasPred.has(k)) orderedStarts.push(k);
      for (const k of nextMap.keys()) if (hasPred.has(k)) orderedStarts.push(k);

      const loops = [];
      const visited = new Set();
      for (const startK of orderedStarts) {
        if (visited.has(startK)) continue;
        const raw = [];
        let cur = startK;
        let guard = 0;
        while (cur !== undefined && !visited.has(cur) && guard++ < 40000) {
          visited.add(cur);
          const node = nextMap.get(cur);
          if (!node) break;
          raw.push(node.pt);
          cur = node.next;
        }
        if (raw.length < 10) continue;
        const isClosed = cur === startK && Math.hypot(raw[0][0] - raw[raw.length - 1][0], raw[0][1] - raw[raw.length - 1][1]) < 8;

        // 4 passes of shrink-free Taubin smoothing (pins open endpoints at canvas borders so open contours NEVER snap closed!)
        let pts = raw;
        for (let pass = 0; pass < 4; pass++) {
          const n = pts.length;
          for (const lam of [0.34, -0.35]) {
            const sm = new Array(n);
            for (let i = 0; i < n; i++) {
              if (!isClosed && (i === 0 || i === n - 1)) { sm[i] = pts[i]; continue; }
              const a = pts[(i - 1 + n) % n], b = pts[i], c = pts[(i + 1) % n];
              const avgX = (a[0] + c[0]) * 0.5, avgY = (a[1] + c[1]) * 0.5;
              sm[i] = [b[0] + lam * (avgX - b[0]), b[1] + lam * (avgY - b[1])];
            }
            pts = sm;
          }
        }

        // Decimate to ~2.4px spacing and build rich tangent/normal samples for drawCalligraphicInk
        const dec = [pts[0]];
        for (let i = 1; i < pts.length; i++) {
          const prev = dec[dec.length - 1];
          if (Math.hypot(pts[i][0] - prev[0], pts[i][1] - prev[1]) >= 2.3) dec.push(pts[i]);
        }
        if (dec.length < 6) continue;
        const n = dec.length;
        // Signed polygon area so we always know which turning sign is CONCAVE (inward V-notch) vs CONVEX (outer tip)!
        let signedArea = 0;
        for (let i = 0; i < n; i++) {
          const a = dec[i], b = dec[(i + 1) % n];
          signedArea += a[0] * b[1] - b[0] * a[1];
        }
        const orientSign = signedArea >= 0 ? 1 : -1;

        let total = 0;
        const cum = [0];
        for (let i = 1; i < n; i++) {
          total += Math.hypot(dec[i][0] - dec[i - 1][0], dec[i][1] - dec[i - 1][1]);
          cum.push(total);
        }
        total = Math.max(1e-4, isClosed ? total + Math.hypot(dec[0][0] - dec[n - 1][0], dec[0][1] - dec[n - 1][1]) : total);
        const chord = Math.min(3, Math.max(2, Math.floor(n / 12)));
        const idxClamp = (k) => (isClosed ? (k + n) % n : clamp(k, 0, n - 1));
        const samples = dec.map((p, i) => {
          const a1 = dec[idxClamp(i - 1)], c1 = dec[idxClamp(i + 1)];
          const a2 = dec[idxClamp(i - chord)], c2 = dec[idxClamp(i + chord)];
          let tx = c1[0] - a1[0], ty = c1[1] - a1[1];
          const l = Math.hypot(tx, ty) || 1;
          tx /= l; ty /= l;
          // Outward unit normal consistent with winding
          const nx = -ty * orientSign, ny = tx * orientSign;
          // Measure turning angle over ~7px chord so ONLY genuine V-notches & corners get `溜まり` ink pooling!
          let u1x = p[0] - a2[0], u1y = p[1] - a2[1];
          let u2x = c2[0] - p[0], u2y = c2[1] - p[1];
          const ul1 = Math.hypot(u1x, u1y) || 1, ul2 = Math.hypot(u2x, u2y) || 1;
          u1x /= ul1; u1y /= ul1; u2x /= ul2; u2y /= ul2;
          const dot = clamp(u1x * u2x + u1y * u2y, -1, 1);
          const cross = (u1x * u2y - u1y * u2x) * orientSign;
          const turn = Math.sqrt(Math.max(0, (1 - dot) * 0.5));
          const isConcave = cross < -0.06;
          const concave = isConcave ? turn : 0;
          const corner = clamp(turn * (isConcave ? 1.55 : 0.42), 0, 1.35);
          return { x: p[0], y: p[1], t: cum[i] / total, tx, ty, nx, ny, corner, concave, w: 1 };
        });
        samples.closed = isClosed;
        loops.push(samples);
      }
      return loops;
    }

    /**
     * Seamless multi-part living-form sculptor (`s.sculpt(parts, fn, opts)`):
     * Unifies any mix of `{ tube }`, `{ organic }`, `{ lock }`, `{ circle }`, `{ ellipse }`, and `{ carve: true }`
     * into ONE continuous silhouette mask with ZERO internal joint seams, clips base fill & arbitrary painterly shading
     * inside it, optionally adds concave-notch inward flow creases (`parting`) & soft `dropShadow`, and draws
     * variable-weight calligraphic G-pen ink with automatic `溜まり` V-notch pooling around ONLY the merged silhouette!
     */
    function sculpt(layer, parts, fn, opts = {}, makeSubStudio) {
      if (!Array.isArray(parts) || !parts.length) return { bounds: [0, 0, 0, 0], contours: [] };
      const mask = canvas(W, H);
      const mx = mask.getContext('2d');
      mx.fillStyle = '#000';
      let minX = W, minY = H, maxX = 0, maxY = 0;
      const expand = (x, y) => {
        if (x < minX) minX = x; if (y < minY) minY = y;
        if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      };

      // Helper: build a smooth curved tapering lock/feather/fin from centerline points `[p0, p1, ..., tip]` + width
      const lockContour = (pts, wStart, wMid, wTip = 0.4) => {
        const sp = sampleOrganic(pts, { closed: false, step: 3 });
        if (sp.length < 3) return [];
        const left = [], right = [];
        for (let i = 0; i < sp.length; i++) {
          const p = sp[i];
          const t = p.t;
          // Organic bell-tapered width profile: broad at base/upper-mid, razor-smooth sickle taper to sharp tip!
          const prof = t < 0.35
            ? wStart + (wMid - wStart) * smooth(0, 0.35, t)
            : wMid * Math.pow(1 - (t - 0.35) / 0.65, 0.82) + wTip * ((t - 0.35) / 0.65);
          const hw = Math.max(0.2, prof * 0.5);
          left.push({ x: p.x + p.nx * hw, y: p.y + p.ny * hw });
          right.push({ x: p.x - p.nx * hw, y: p.y - p.ny * hw });
        }
        right.reverse();
        return [...left, ...right];
      };

      for (const part of parts) {
        if (!part) continue;
        mx.globalCompositeOperation = part.carve ? 'destination-out' : 'source-over';
        if (part.circle) {
          const [cx, cy, r] = part.circle.map(Number);
          mx.beginPath(); mx.arc(cx, cy, Math.max(0.5, r), 0, Math.PI * 2); mx.fill();
          if (!part.carve) { expand(cx - r, cy - r); expand(cx + r, cy + r); }
        } else if (part.ellipse) {
          const [cx, cy, rx, ry, deg = 0] = part.ellipse.map(Number);
          mx.beginPath(); mx.ellipse(cx, cy, Math.max(0.5, rx), Math.max(0.5, ry), (deg * Math.PI) / 180, 0, Math.PI * 2); mx.fill();
          if (!part.carve) { const rm = Math.max(rx, ry); expand(cx - rm, cy - rm); expand(cx + rm, cy + rm); }
        } else if (part.lock && Array.isArray(part.lock)) {
          const w0 = Number(part.width ?? 36);
          const wMid = Number(part.midWidth ?? w0 * 0.92);
          const sPts = lockContour(part.lock, w0, wMid, Number(part.tipWidth ?? 0.5));
          if (sPts.length >= 3) {
            traceSamples(mx, sPts, true);
            mx.fill();
            if (!part.carve) for (const p of sPts) expand(p.x, p.y);
          }
        } else {
          const sPts = polyFromShape(part.tube ? { tube: part.tube, opts: part.opts ?? part } : (part.organic ?? part.points ?? part), part.opts ?? part);
          if (sPts.length >= 3) {
            traceSamples(mx, sPts, true);
            mx.fill();
            if (!part.carve) for (const p of sPts) expand(p.x, p.y);
          }
        }
      }
      mx.globalCompositeOperation = 'source-over';
      if (maxX <= minX || maxY <= minY) return { bounds: [0, 0, 0, 0], contours: [] };
      const bounds = [minX, minY, maxX - minX, maxY - minY];

      const contours = (opts.outline || opts.parting) ? traceMaskContours(mask, minX, minY, maxX, maxY, 1) : [];

      const work = canvas(W, H);
      if (opts.color !== undefined || opts.stops !== undefined || opts.material !== undefined) {
        fill(work, {
          ...opts,
          region: [[minX - 2, minY - 2], [maxX + 2, minY - 2], [maxX + 2, maxY + 2], [minX - 2, maxY + 2]],
          fill: typeof opts.fill === 'string' ? opts.fill : 'flat',
          color: opts.color ?? '#f5e8e6',
          mura: opts.mura ?? 0.14,
          outline: undefined,
        });
      }

      if (typeof fn === 'function') {
        const subStudio = makeSubStudio(work);
        fn(subStudio, subStudio.ctx, { bounds, contours });
        if (typeof subStudio.flush === 'function') subStudio.flush();
      }

      const wx = work.getContext('2d');
      // 2D Anime Cel-Watercolor Form Volume (`1影` + `2影` + `水彩境界` wet rim + subsurface `血色境界` + ambient `反射光`)
      if (opts.shadow && opts.formShade !== false && Number.isFinite(minX) && Number.isFinite(minY)) {
        const rx0 = Math.max(0, Math.floor(minX) - 2);
        const ry0 = Math.max(0, Math.floor(minY) - 2);
        const rx1 = Math.min(W, Math.ceil(maxX) + 2);
        const ry1 = Math.min(H, Math.ceil(maxY) + 2);
        const rw = rx1 - rx0, rh = ry1 - ry0;
        if (rw >= 4 && rh >= 4) {
          const cxMid = (rx0 + rx1) * 0.5, cyMid = (ry0 + ry1) * 0.5;
          let lx = -0.68, ly = -0.73;
          if (Array.isArray(opts.light) && opts.light.length >= 2) {
            const dx = Number(opts.light[0]) - cxMid, dy = Number(opts.light[1]) - cyMid;
            const dl = Math.hypot(dx, dy) || 1;
            lx = dx / dl; ly = dy / dl;
          } else if (opts.light !== undefined && Number.isFinite(Number(opts.light))) {
            const rad = (Number(opts.light) * Math.PI) / 180;
            lx = Math.cos(rad); ly = Math.sin(rad);
          }
          const mImg = mask.getContext('2d').getImageData(rx0, ry0, rw, rh).data;
          const mAlpha = new Float32Array(rw * rh);
          for (let i = 0; i < rw * rh; i++) mAlpha[i] = mImg[i * 4 + 3];
          const bevR = clamp(Math.round(Math.min(rw, rh) * 0.16), 3, 24);
          const bev = blurAlpha(mAlpha, rw, rh, bevR);
          const wImg = wx.getImageData(rx0, ry0, rw, rh);
          const wd = wImg.data;
          const sh1 = parseColor(opts.shadow);
          const sh2 = opts.shadow2 ? parseColor(opts.shadow2) : null;
          const sssCol = opts.sss ? parseColor(opts.sss) : null;
          const rimCol = opts.rim && opts.rim !== false ? parseColor(typeof opts.rim === 'string' ? opts.rim : '#fff7e8') : null;
          const shOp = clamp(Number(opts.shadowOpacity ?? 0.48), 0.08, 0.88);
          const wetEdgeStr = clamp(Number(opts.waterEdge ?? 0.34), 0, 0.85);
          const nForm = noise2((seed * 29 + 17) >>> 0);
          const nTemp = noise2((seed * 53 + 41) >>> 0);
          const invRx = 2 / Math.max(8, rw), invRy = 2 / Math.max(8, rh);
          for (let y = 1; y < rh - 1; y++) {
            const py = (y + ry0 - cyMid) * invRy;
            for (let x = 1; x < rw - 1; x++) {
              const idx = y * rw + x;
              if (mAlpha[idx] < 8) continue;
              const p4 = idx * 4;
              const wa = wd[p4 + 3];
              if (wa < 8) continue;
              let r = wd[p4], g = wd[p4 + 1], b = wd[p4 + 2];
              const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
              if (lum > 0.994) continue;
              const specKeep = 1 - smooth(0.978, 0.996, lum);
              const px = (x + rx0 - cxMid) * invRx;
              const macroDot = -(px * lx + py * ly); // >0 toward light, <0 away from light
              const gx = (bev[idx - 1] - bev[idx + 1]) / (255 * 0.32);
              const gy = (bev[idx - rw] - bev[idx + rw]) / (255 * 0.32);
              const gLen = Math.hypot(gx, gy);
              const nx = gLen > 1 ? gx / gLen : gx;
              const ny = gLen > 1 ? gy / gLen : gy;
              const normDot = nx * lx + ny * ly;
              const brushMod = (fbm(nForm, (x + rx0) * 0.85, (y + ry0) * 0.85, 26, 2) - 0.5) * 0.22;
              // Sunlit contour stays crisp & bright right to the edge; shadow side gets decisive 2D cel plane + soft bevel
              const shade = macroDot * 0.58 + normDot * (macroDot > 0.16 && normDot > -0.08 ? 0.12 : 0.42) + brushMod;
              let t1 = smooth(-0.16, 0.06, -shade);
              // Ambient bounce lift (`反射光`) near shadow-side outer edge so shadows breathe like watercolor
              const edgeProx = 1 - clamp(bev[idx] / 190, 0, 1);
              if (t1 > 0.52) t1 *= (1 - edgeProx * 0.24);
              // Subtle mineral hue oscillation inside washes (`色相揺らぎ`)
              const temp = (fbm(nTemp, x + rx0, y + ry0, 34, 2) - 0.49) * 11 * (0.35 + 0.65 * t1);
              r += temp * 0.65; g += temp * 0.12; b -= temp * 0.65;
              if (t1 > 0.01) {
                const k1 = t1 * shOp * specKeep;
                // Hue-shifted multiply-wash blend preserving underlying detail contrast
                const mr = (r * sh1[0]) / 255, mg = (g * sh1[1]) / 255, mb = (b * sh1[2]) / 255;
                const tr = sh1[0] * 0.58 + mr * 0.42;
                const tg = sh1[1] * 0.58 + mg * 0.42;
                const tb = sh1[2] * 0.58 + mb * 0.42;
                r += (tr - r) * k1; g += (tg - g) * k1; b += (tb - b) * k1;
                // Terminator band (`水彩境界` pigment rim + warm subsurface `血色ライン`)
                const termBand = smooth(0.14, 0.46, t1) * (1 - smooth(0.50, 0.86, t1));
                if (termBand > 0.02) {
                  if (sssCol) {
                    const ks = termBand * 0.42;
                    r += (sssCol[0] - r) * ks; g += (sssCol[1] - g) * ks; b += (sssCol[2] - b) * ks;
                  } else if (wetEdgeStr > 0.01) {
                    const kw = termBand * wetEdgeStr * 0.55;
                    r += (sh1[0] * 0.92 - r) * kw + 7 * kw;
                    g += (sh1[1] * 0.88 - g) * kw;
                    b += (sh1[2] * 0.96 - b) * kw + 4 * kw;
                  }
                }
                if (sh2) {
                  const t2 = smooth(0.24, 0.46, -shade) * (1 - edgeProx * 0.45) * shOp * 0.72;
                  if (t2 > 0.01) {
                    r += (sh2[0] - r) * t2; g += (sh2[1] - g) * t2; b += (sh2[2] - b) * t2;
                  }
                }
              }
              if (rimCol && normDot > 0.28 && macroDot > -0.10 && edgeProx > 0.25) {
                const kr = smooth(0.28, 0.72, normDot) * smooth(0.25, 0.82, edgeProx) * 0.46;
                r += (rimCol[0] - r) * kr; g += (rimCol[1] - g) * kr; b += (rimCol[2] - b) * kr;
              }
              wd[p4] = clamp(Math.round(r), 0, 255);
              wd[p4 + 1] = clamp(Math.round(g), 0, 255);
              wd[p4 + 2] = clamp(Math.round(b), 0, 255);
            }
          }
          wx.putImageData(wImg, rx0, ry0);
        }
      }
      // Optional automatic delicate inward parting strokes emerging from concave V-notches toward `toward` (clipped INSIDE mask!)
      if (opts.parting && contours.length) {
        const pOpt = opts.parting === true ? {} : opts.parting;
        const toward = Array.isArray(pOpt.toward) ? pOpt.toward.map(Number) : [(minX + maxX) * 0.5, minY + (maxY - minY) * 0.18];
        const minTurn = clamp(Number(pOpt.minTurn ?? 0.34), 0.15, 0.9);
        const pCol = pOpt.color ?? (typeof opts.outline === 'object' ? opts.outline.color : opts.outline) ?? '#302b47';
        const pW = Math.max(0.6, Number(pOpt.width ?? 1.25));
        const pLenRatio = clamp(Number(pOpt.length ?? 0.42), 0.1, 0.9);
        const pOp = clamp(Number(pOpt.opacity ?? 0.72), 0.1, 1);
        for (const loop of contours) {
          const ln = loop.length;
          let lastIdx = -10;
          for (let i = 0; i < ln; i++) {
            const p = loop[i];
            if (p.concave < minTurn) continue;
            // Local maximum check over ±4 samples so each V-notch emits exactly ONE crisp tapered parting line
            let isPeak = true;
            for (let k = -4; k <= 4; k++) {
              if (k !== 0 && loop[(i + k + ln) % ln].concave > p.concave) { isPeak = false; break; }
            }
            if (!isPeak || i - lastIdx < 7) continue;
            lastIdx = i;
            const dx = toward[0] - p.x, dy = toward[1] - p.y;
            const dist = Math.hypot(dx, dy);
            if (dist < 18) continue;
            const segLen = dist * pLenRatio * clamp(p.concave * 1.15, 0.55, 1.1);
            const ux = dx / dist, uy = dy / dist;
            // Smooth gentle arch straight toward focal whorl (zero sideways normal kink at sharp V-notch apexes!)
            const arch = ((i % 2 === 0 ? 1 : -1) * segLen * 0.045);
            const m1 = [p.x + ux * segLen * 0.48 - uy * arch, p.y + uy * segLen * 0.48 + ux * arch];
            const m2 = [p.x + ux * segLen, p.y + uy * segLen];
            const sCurve = sampleOrganic([[p.x, p.y], m1, m2], { closed: false, step: 2.0 });
            drawCalligraphicInk(wx, sCurve, {
              role: 'hair', color: pCol, width: pW, opacity: pOp, taperStart: 0.15, taperEnd: 0.98, lightFade: 0.25, sketch: 0,
            }, false);
          }
        }
      }

      wx.globalCompositeOperation = 'destination-in';
      wx.drawImage(mask, 0, 0);
      wx.globalCompositeOperation = 'source-over';

      const lx = layer.getContext('2d');
      // Optional soft watercolor cast shadow underneath the entire sculpted silhouette (e.g., hair casting soft shadow onto face/neck!)
      if (opts.dropShadow) {
        const ds = opts.dropShadow === true ? {} : opts.dropShadow;
        const off = Array.isArray(ds.offset) ? ds.offset.map(Number) : [0, 8];
        const dsCol = parseColor(ds.color ?? '#8b7fa8');
        const dsOp = clamp(Number(ds.opacity ?? 0.26), 0.02, 0.9);
        const dsBlur = Math.max(0, Number(ds.blur ?? 4));
        const shBuf = canvas(W, H);
        const sx = shBuf.getContext('2d');
        sx.save();
        sx.translate(off[0], off[1]);
        sx.drawImage(mask, 0, 0);
        sx.globalCompositeOperation = 'source-in';
        sx.fillStyle = rgbCss(dsCol, dsOp);
        sx.fillRect(0, 0, W, H);
        sx.restore();
        lx.save();
        if (dsBlur > 0.2) lx.filter = `blur(${dsBlur.toFixed(1)}px)`;
        lx.drawImage(shBuf, 0, 0);
        lx.restore();
      }

      lx.save();
      if (opts.opacity !== undefined) lx.globalAlpha = clamp(Number(opts.opacity), 0, 1);
      if (opts.blend) lx.globalCompositeOperation = BLENDS_IN[opts.blend] ?? 'source-over';
      lx.drawImage(work, 0, 0);
      lx.restore();

      if (opts.outline && contours.length) {
        const oObj = typeof opts.outline === 'string'
          ? { color: opts.outline }
          : opts.outline === true ? {} : { ...opts.outline };
        if (opts.color && oObj.traceColor === undefined) oObj.traceColor = opts.color;
        if (opts.light !== undefined && oObj.light === undefined) oObj.light = opts.light;
        for (const loop of contours) drawCalligraphicInk(lx, loop, oObj, loop.closed !== false);
      }

      return { bounds, contours };
    }

    /**
     * Continuous-Mass Subtractive V-Notch & Sliver Sculptor (`s.curtain(mass, notches, fn, opts)`):
     * Start from ONE continuous enveloping silhouette (hair curtain, flowing cape, tattered cloak, fur mane, skirt hem)
     * and carve razor-pointed curved V-notches `{ from, to, width, curve, sliver }` cleanly inward — ZERO flat
     * castle-battlement gaps! Automatically adds optional `creviceShadow` (deep `2影` wedges inside every V-apex),
     * upward tapered `parting` lines toward `whorl`, `dropShadow`, and `溜まり` + `colorTrace` unified outer ink!
     */
    function curtain(layer, mass, notches, fn, opts = {}, makeSubStudio) {
      const parts = [];
      if (Array.isArray(mass)) {
        if (mass.length && Array.isArray(mass[0]) && typeof mass[0][0] === 'number') {
          parts.push({ organic: mass });
        } else {
          for (const m of mass) parts.push(m);
        }
      } else if (mass && typeof mass === 'object') {
        parts.push(mass);
      }
      const notchList = Array.isArray(notches) ? notches : [];
      const carvedTips = [];
      for (let i = 0; i < notchList.length; i++) {
        const nt = notchList[i];
        if (!nt) continue;
        const from = (nt.from ?? nt[0])?.map(Number);
        const to = (nt.to ?? nt[1])?.map(Number);
        if (!from || !to) continue;
        const dx = to[0] - from[0], dy = to[1] - from[1];
        const len = Math.hypot(dx, dy);
        if (len < 6) continue;
        const nx = -dy / len, ny = dx / len;
        const w = Math.max(4, Number(nt.width ?? len * 0.28));
        const curve = Number(nt.curve ?? 0) * len;
        const flare = clamp(Number(nt.flare ?? 1.18), 0.55, 2.2);
        // Extend `from` outward so the carved bell-flared V-mouth cuts cleanly past the outer envelope hem!
        // Concave bell-flared notch sides automatically sculpt CONVEX sickle-tipped hair/cape locks (ZERO flat chopped teeth!)
        const ux = dx / len, uy = dy / len;
        const mouth = [from[0] - ux * Math.max(16, w * 0.65), from[1] - uy * Math.max(16, w * 0.65)];
        const low = [from[0] + ux * (len * 0.16) + nx * curve * 0.45, from[1] + uy * (len * 0.16) + ny * curve * 0.45];
        const mid = [from[0] + ux * (len * 0.54) + nx * curve, from[1] + uy * (len * 0.54) + ny * curve];
        const high = [from[0] + ux * (len * 0.80) + nx * curve * 0.65, from[1] + uy * (len * 0.80) + ny * curve * 0.65];
        const lMouth = [mouth[0] + nx * w * 0.96 * flare, mouth[1] + ny * w * 0.96 * flare];
        const rMouth = [mouth[0] - nx * w * 0.96 * flare, mouth[1] - ny * w * 0.96 * flare];
        const lLow = [low[0] + nx * w * 0.46 * flare, low[1] + ny * w * 0.46 * flare];
        const rLow = [low[0] - nx * w * 0.46 * flare, low[1] - ny * w * 0.46 * flare];
        const lMid = [mid[0] + nx * w * 0.17, mid[1] + ny * w * 0.17];
        const rMid = [mid[0] - nx * w * 0.17, mid[1] - ny * w * 0.17];
        const lHigh = [high[0] + nx * w * 0.055, high[1] + ny * w * 0.055];
        const rHigh = [high[0] - nx * w * 0.055, high[1] - ny * w * 0.055];
        parts.push({
          carve: true,
          organic: [
            [lMouth[0], lMouth[1], { sharp: true }],
            lLow,
            lMid,
            lHigh,
            [to[0], to[1], { sharp: true }],
            rHigh,
            rMid,
            rLow,
            [rMouth[0], rMouth[1], { sharp: true }],
          ],
          opts: { tension: 0.46 },
        });
        carvedTips.push({ from, to, mid, nx, ny, len, w, sliver: nt.sliver });

        // Optional delicate organic sub-strand sliver splitting gracefully down from the V-apex (big-medium-small rhythm!)
        if (nt.sliver) {
          const slSide = Number(nt.sliverSide ?? (i % 2 === 0 ? 1 : -1));
          const slW = Number(typeof nt.sliver === 'number' ? nt.sliver : Math.max(6, w * 0.26));
          const sRoot = [to[0] + ux * 10, to[1] + uy * 10];
          const sMid = [mid[0] + nx * slSide * w * 0.06, mid[1] + ny * slSide * w * 0.06];
          const sTip = [from[0] + nx * slSide * w * 0.12 + ux * len * 0.08, from[1] + ny * slSide * w * 0.12 + uy * len * 0.08];
          parts.push({ lock: [sRoot, sMid, sTip], width: slW * 1.15, midWidth: slW * 0.72, tipWidth: 0.35 });
        }
      }

      const wrappedFn = (cs, ctx, info) => {
        if (typeof fn === 'function') fn(cs, ctx, info);
        const whorl = Array.isArray(opts.whorl ?? opts.parting?.toward) ? (opts.whorl ?? opts.parting?.toward).map(Number) : null;
        // Optional crisp `2影` dark occlusion wedges tucked right into every carved V-notch apex!
        if (opts.creviceShadow && carvedTips.length) {
          const csOpt = opts.creviceShadow === true ? {} : opts.creviceShadow;
          const shCol = csOpt.color ?? '#5a68a6';
          const shOp = clamp(Number(csOpt.opacity ?? 0.46), 0.05, 0.9);
          const shSide = Number(csOpt.side ?? 1);
          for (const tip of carvedTips) {
            const upX = whorl ? (whorl[0] - tip.to[0]) : (tip.to[0] - tip.from[0]);
            const upY = whorl ? (whorl[1] - tip.to[1]) : (tip.to[1] - tip.from[1]);
            const ul = Math.hypot(upX, upY) || 1;
            const ext = Math.min(tip.len * 0.85, ul * 0.55);
            const pTop = [tip.to[0] + (upX / ul) * ext, tip.to[1] + (upY / ul) * ext];
            cs.brush([pTop, tip.to, [tip.mid[0] + tip.nx * shSide * tip.w * 0.48, tip.mid[1] + tip.ny * shSide * tip.w * 0.48]], {
              width: [Math.max(8, tip.w * 0.36), Math.max(12, tip.w * 0.62)],
              color: shCol,
              edge: 'hard-soft',
              softSide: shSide,
              pool: 0.25,
              opacity: shOp,
              blend: csOpt.blend ?? 'multiply',
            });
          }
        }
        // Clean analytical upward parting strokes directly from each carved V-notch apex toward `whorl`!
        if ((opts.parting || opts.whorl) && opts.parting !== false && carvedTips.length) {
          const pOpt = typeof opts.parting === 'object' ? opts.parting : {};
          const pCol = pOpt.color ?? (typeof opts.outline === 'object' ? opts.outline.color : opts.outline) ?? '#353052';
          const pW = Math.max(0.6, Number(pOpt.width ?? 1.15));
          const pLenRatio = clamp(Number(pOpt.length ?? 0.46), 0.12, 0.88);
          const pOp = clamp(Number(pOpt.opacity ?? 0.74), 0.1, 1);
          for (const tip of carvedTips) {
            const tx = whorl ? (whorl[0] - tip.to[0]) : (tip.to[0] - tip.from[0]);
            const ty = whorl ? (whorl[1] - tip.to[1]) : (tip.to[1] - tip.from[1]);
            const tl = Math.hypot(tx, ty) || 1;
            const pLen = whorl ? tl * pLenRatio : tip.len * 0.55;
            const ux = tx / tl, uy = ty / tl;
            const bend = (tip.mid[0] - (tip.from[0] + tip.to[0]) * 0.5) * 0.35;
            const m1 = [tip.to[0] + ux * pLen * 0.48 - uy * bend, tip.to[1] + uy * pLen * 0.48 + ux * bend];
            const m2 = [tip.to[0] + ux * pLen, tip.to[1] + uy * pLen];
            cs.ink([tip.to, m1, m2], {
              role: 'hair', color: pCol, width: pW, opacity: pOp, taperStart: 0.1, taperEnd: 0.98, lightFade: 0.28, sketch: 0, colorTrace: 0.65,
            });
          }
        }
      };

      const sculptOpts = { ...opts, parting: false };
      return sculpt(layer, parts, wrappedFn, sculptOpts, makeSubStudio);
    }

    const { headGuide, pose, persp } = createGuides({ W, H });
    const { tufts, iris, celShade, brush, fold, fan } = createDetails({
      W, H, seed, canvas, dirOf, sampleOrganic, drawCalligraphicInk, polyFromShape, traceSamples, boundsOfSamples, traceMaskContours,
    });

    return {
      sampleOrganic,
      drawCalligraphicInk,
      ink,
      organic,
      tube,
      clip,
      sculpt,
      curtain,
      fan,
      airbrush,
      celShade,
      brush,
      fold,
      tufts,
      iris,
      headGuide,
      pose,
      persp,
    };
  }
