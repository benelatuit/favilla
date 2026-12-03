// Favilla paint engine — crisp integer pixel-art rasterizer (palettes, hue-shift ramps, Bayer dithering, sel-out, 9-slice, tiles & spritesheets).
  const PIXEL_PALETTES = {
    pico8: [
      '#000000', '#1d2b53', '#7e2553', '#008751', '#ab5236', '#5f574f', '#c2c3c7', '#fff1e8',
      '#ff004d', '#ffa300', '#ffec27', '#00e436', '#29adff', '#83769c', '#ff77a8', '#ffccaa',
    ],
    sweetie16: [
      '#1a1c2c', '#5d275d', '#b13e53', '#ef7d57', '#ffcd75', '#a7f070', '#38b764', '#257179',
      '#29366f', '#3b5dc9', '#41a6f6', '#73eff7', '#f4f4f4', '#94b0c2', '#566c86', '#333c57',
    ],
    endesga32: [
      '#be4a2f', '#d77643', '#ead4aa', '#e4a672', '#b86f50', '#733e39', '#3e2731', '#a22633',
      '#e43b44', '#f77622', '#feae34', '#fee761', '#63c74d', '#3e8948', '#265c42', '#193c3e',
      '#124e89', '#0099db', '#2ce8f5', '#ffffff', '#c0cbdc', '#8b9bb4', '#5a6988', '#3a4466',
      '#262b44', '#181425', '#ff0044', '#68386c', '#b55088', '#f6757a', '#e8b796', '#c28569',
    ],
    gbc: ['#0f380f', '#306230', '#8bac0f', '#9bbc0f'],
    apollo: [
      '#172038', '#253a5e', '#3c5e8b', '#4f8fba', '#73bed3', '#a4dddb', '#19332d', '#25562e',
      '#468232', '#75a743', '#a8ca58', '#d0da91', '#4d2b32', '#7a4841', '#ad7757', '#c09473',
      '#d7b594', '#e7d5b3', '#341c27', '#602c2c', '#884b2b', '#be772b', '#de9e41', '#e8c170',
    ],
    cyber: [
      '#0b0d17', '#161b2e', '#262f4d', '#43527a', '#7c8db5', '#d5e0f7', '#ffffff', '#ff2a6d',
      '#ff719b', '#ff9e44', '#ffe066', '#05ffa1', '#01cdfe', '#7b61ff', '#b967ff', '#3a1c5a',
    ],
    cozy: [
      '#241c2c', '#3d3047', '#61506e', '#92829e', '#d1c7d8', '#faf5ef', '#4a2b29', '#7d4438',
      '#b86d4b', '#e0a26c', '#f5d29c', '#30473b', '#4d734f', '#7da661', '#b6cf78', '#2d4466',
      '#4c739e', '#7aa7cc', '#b8d7eb', '#8f3047', '#cc5666', '#f09292', '#c9973b', '#f2cf66',
    ],
  };

  const BAYER_2 = [0, 2, 3, 1];
  const BAYER_4 = [
    0, 8, 2, 10,
    12, 4, 14, 6,
    3, 11, 1, 9,
    15, 7, 13, 5,
  ];
  const BAYER_8 = (() => {
    const out = new Uint8Array(64);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const b4 = BAYER_4[(y & 3) * 4 + (x & 3)];
        const b2 = BAYER_2[((y >> 2) & 1) * 2 + ((x >> 2) & 1)];
        out[y * 8 + x] = b4 * 4 + b2;
      }
    }
    return out;
  })();

  function pxRgbToHsl(r, g, b) {
    const rf = r / 255, gf = g / 255, bf = b / 255;
    const max = Math.max(rf, gf, bf), min = Math.min(rf, gf, bf);
    const l = (max + min) * 0.5;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h = max === rf ? (gf - bf) / d + (gf < bf ? 6 : 0) : max === gf ? (bf - rf) / d + 2 : (rf - gf) / d + 4;
    return [(h * 60 + 360) % 360, s, l];
  }

  function pxHslToRgb(h, s, l) {
    const hn = ((h % 360) + 360) % 360 / 360;
    if (s <= 1e-4) {
      const v = Math.round(clamp(l) * 255);
      return [v, v, v];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const f = (t) => {
      let u = t;
      if (u < 0) u += 1;
      if (u > 1) u -= 1;
      if (u < 1 / 6) return p + (q - p) * 6 * u;
      if (u < 0.5) return q;
      if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
      return p;
    };
    return [Math.round(clamp(f(hn + 1 / 3)) * 255), Math.round(clamp(f(hn)) * 255), Math.round(clamp(f(hn - 1 / 3)) * 255)];
  }

  function pxHex([r, g, b]) {
    const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return `#${h(r)}${h(g)}${h(b)}`;
  }

  function pxHueToward(h, target, t) {
    let diff = ((target - h + 540) % 360) - 180;
    return (h + diff * clamp(t) + 360) % 360;
  }

  /** Generate a pixel-art hue-shifted ramp: cool-shifted rich shadows -> base -> warm-shifted highlights. */
  function pxMakeRamp(baseHex, steps = 4, opts = {}) {
    const [r, g, b] = parseColor(baseHex);
    const [h, s, l] = pxRgbToHsl(r, g, b);
    const n = Math.max(2, Math.min(12, Math.round(steps)));
    const midIdx = opts.baseIndex ?? Math.floor(n * 0.55);
    const shadowHue = opts.shadowHue ?? 248;
    const lightHue = opts.lightHue ?? 52;
    const darkSpan = clamp(opts.darkSpan ?? 0.38, 0.08, 0.72);
    const lightSpan = clamp(opts.lightSpan ?? 0.30, 0.08, 0.65);
    const shift = clamp(opts.hueShift ?? 0.34, 0, 0.8);
    const out = [];
    for (let i = 0; i < n; i++) {
      if (i === midIdx) {
        out.push(pxHex([r, g, b]));
      } else if (i < midIdx) {
        const k = (midIdx - i) / Math.max(1, midIdx);
        const nh = s > 0.06 ? pxHueToward(h, shadowHue, k * shift) : shadowHue;
        const ns = clamp(s > 0.05 ? s + k * 0.12 : s + k * 0.16, 0, 0.96);
        const nl = clamp(l - k * darkSpan * (0.35 + l * 0.85), 0.06, 0.92);
        out.push(pxHex(pxHslToRgb(nh, ns, nl)));
      } else {
        const k = (i - midIdx) / Math.max(1, n - 1 - midIdx);
        const nh = s > 0.06 ? pxHueToward(h, lightHue, k * shift * 0.85) : lightHue;
        const ns = clamp(s - k * 0.08, 0.04, 0.96);
        const nl = clamp(l + k * lightSpan * (0.4 + (1 - l) * 0.85), 0.12, 0.97);
        out.push(pxHex(pxHslToRgb(nh, ns, nl)));
      }
    }
    return out;
  }

  function pxResolvePalette(pal) {
    if (!pal) return null;
    if (typeof pal === 'string') {
      const key = pal.toLowerCase().replace(/[\s_-]+/g, '');
      const list = PIXEL_PALETTES[key];
      return list ? list.map((c) => { const p = parseColor(c); return [p[0] | 0, p[1] | 0, p[2] | 0, 255]; }) : null;
    }
    if (Array.isArray(pal) && pal.length) {
      return pal.map((c) => { const p = parseColor(c); return [p[0] | 0, p[1] | 0, p[2] | 0, Math.round(clamp(p[3] ?? 1) * 255)]; });
    }
    return null;
  }

  function pxNearestColor(r, g, b, palRgba) {
    let best = palRgba[0];
    let bestD = Infinity;
    for (let i = 0; i < palRgba.length; i++) {
      const c = palRgba[i];
      const rm = (r + c[0]) * 0.5;
      const dr = r - c[0], dg = g - c[1], db = b - c[2];
      const d = (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
      if (d < bestD) { bestD = d; best = c; }
    }
    return best;
  }

  function pxCleanL(pts) {
    if (pts.length < 3) return pts;
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const a = out[out.length - 1], b = pts[i], c = pts[i + 1];
      const isL = Math.abs(a[0] - c[0]) === 1 && Math.abs(a[1] - c[1]) === 1 && ((a[0] === b[0] && b[1] === c[1]) || (a[1] === b[1] && b[0] === c[0]));
      if (!isL) out.push(b);
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  function pxBresenham(x0, y0, x1, y1) {
    let ix0 = Math.round(x0), iy0 = Math.round(y0);
    const ix1 = Math.round(x1), iy1 = Math.round(y1);
    const dx = Math.abs(ix1 - ix0), dy = Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1, sy = iy0 < iy1 ? 1 : -1;
    let err = dx - dy;
    const pts = [];
    while (true) {
      pts.push([ix0, iy0]);
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = err * 2;
      if (e2 > -dy) { err -= dy; ix0 += sx; }
      if (e2 < dx) { err += dx; iy0 += sy; }
    }
    return pts;
  }

  function createPixelStudio(targetCanvas, opts = {}) {
    const W = targetCanvas.width, H = targetCanvas.height;
    const rawCtx = targetCanvas.getContext('2d');
    rawCtx.imageSmoothingEnabled = false;
    let tile = Boolean(opts.tile);
    let seed = opts.seed ?? 1;
    let imgData = null;
    let dirty = false;
    let ox = 0, oy = 0;
    let clip = [0, 0, W, H];
    let mirrorCfg = null;
    let palRgba = pxResolvePalette(opts.palette);
    let lockPalette = Boolean(opts.lockPalette ?? (palRgba != null));
    const sheetMeta = opts.sheetSink ?? null;
    const backdropCanvas = opts.backdrop ?? null;

    const ensure = () => {
      if (!imgData) imgData = rawCtx.getImageData(0, 0, W, H);
      return imgData.data;
    };
    const flush = () => {
      if (dirty && imgData) {
        rawCtx.putImageData(imgData, 0, 0);
        dirty = false;
      }
    };
    const sync = () => {
      imgData = rawCtx.getImageData(0, 0, W, H);
      dirty = false;
    };

    const resolveCol = (c) => {
      if (c === null || c === undefined || c === '' || c === 'transparent' || c === 'none') return [0, 0, 0, 0];
      if (typeof c === 'number' && palRgba && palRgba.length) {
        const idx = ((Math.round(c) % palRgba.length) + palRgba.length) % palRgba.length;
        return palRgba[idx];
      }
      const p = parseColor(c);
      const a = Math.round(clamp(p[3] ?? 1) * 255);
      if (a <= 0) return [0, 0, 0, 0];
      if (lockPalette && palRgba && palRgba.length) {
        const q = pxNearestColor(p[0], p[1], p[2], palRgba);
        return [q[0], q[1], q[2], a];
      }
      return [p[0] | 0, p[1] | 0, p[2] | 0, a];
    };

    const putRaw = (x, y, rgba, blend = false) => {
      let ix = x | 0, iy = y | 0;
      if (tile) {
        ix = ((ix % W) + W) % W;
        iy = ((iy % H) + H) % H;
      }
      if (ix < clip[0] || iy < clip[1] || ix >= clip[0] + clip[2] || iy >= clip[1] + clip[3]) return;
      if (ix < 0 || iy < 0 || ix >= W || iy >= H) return;
      const d = ensure();
      const i = (iy * W + ix) * 4;
      const a = rgba[3];
      if (!blend || a === 255 || a === 0) {
        d[i] = rgba[0]; d[i + 1] = rgba[1]; d[i + 2] = rgba[2]; d[i + 3] = a;
      } else {
        const sa = a / 255, da = d[i + 3] / 255, oa = sa + da * (1 - sa);
        if (oa > 1e-4) {
          d[i] = Math.round((rgba[0] * sa + d[i] * da * (1 - sa)) / oa);
          d[i + 1] = Math.round((rgba[1] * sa + d[i + 1] * da * (1 - sa)) / oa);
          d[i + 2] = Math.round((rgba[2] * sa + d[i + 2] * da * (1 - sa)) / oa);
          d[i + 3] = Math.round(oa * 255);
        }
      }
      dirty = true;
    };

    const setPx = (x, y, rgba, blend = false) => {
      const gx = Math.round(x) + ox;
      const gy = Math.round(y) + oy;
      putRaw(gx, gy, rgba, blend);
      if (mirrorCfg) {
        const mx = mirrorCfg.x !== undefined ? Math.round(mirrorCfg.x * 2 - 1) - gx : null;
        const my = mirrorCfg.y !== undefined ? Math.round(mirrorCfg.y * 2 - 1) - gy : null;
        if (mx !== null) putRaw(mx, gy, rgba, blend);
        if (my !== null) putRaw(gx, my, rgba, blend);
        if (mx !== null && my !== null) putRaw(mx, my, rgba, blend);
      }
    };

    const getPx = (x, y) => {
      let ix = Math.round(x) + ox, iy = Math.round(y) + oy;
      if (tile) { ix = ((ix % W) + W) % W; iy = ((iy % H) + H) % H; }
      if (ix < 0 || iy < 0 || ix >= W || iy >= H) return [0, 0, 0, 0];
      const d = ensure();
      const i = (iy * W + ix) * 4;
      return [d[i], d[i + 1], d[i + 2], d[i + 3]];
    };

    const drawPts = (pts, col, opts = {}) => {
      const rgba = resolveCol(col);
      const list = opts.pixelPerfect ? pxCleanL(pts) : pts;
      const size = Math.max(1, Math.round(opts.size ?? 1));
      const r0 = -Math.floor((size - 1) / 2);
      for (let i = 0; i < list.length; i++) {
        const [px, py] = list[i];
        if (size === 1) setPx(px, py, rgba, Boolean(opts.blend));
        else {
          for (let dy = 0; dy < size; dy++)
            for (let dx = 0; dx < size; dx++) setPx(px + r0 + dx, py + r0 + dy, rgba, Boolean(opts.blend));
        }
      }
    };

    const api = {
      W,
      H,
      palettes: PIXEL_PALETTES,
      ramp: (baseHex, steps = 4, o = {}) => pxMakeRamp(baseHex, steps, o),
      setPalette: (pal, lock = true) => { palRgba = pxResolvePalette(pal); lockPalette = Boolean(lock && palRgba); return api; },
      palette: (pal, lock = true) => api.setPalette(pal, lock),
      origin: (x = 0, y = 0) => { ox = Math.round(x); oy = Math.round(y); return api; },
      clip: (x = 0, y = 0, w = W, h = H) => { clip = [Math.round(x), Math.round(y), Math.round(w), Math.round(h)]; return api; },
      resetClip: () => { clip = [0, 0, W, H]; ox = 0; oy = 0; return api; },
      mirror: (cfg) => { mirrorCfg = cfg ? (typeof cfg === 'number' ? { x: cfg } : cfg) : null; return api; },
      sync,
      flush,
      get: (x, y) => getPx(x, y),
      dot: (x, y, c, o = {}) => { setPx(x, y, resolveCol(c), Boolean(o.blend)); return api; },
      clear: (x = 0, y = 0, w = W, h = H) => {
        const zero = [0, 0, 0, 0];
        for (let py = 0; py < Math.round(h); py++)
          for (let px = 0; px < Math.round(w); px++) setPx(Math.round(x) + px, Math.round(y) + py, zero, false);
        return api;
      },
      line: (x0, y0, x1, y1, c, o = {}) => { drawPts(pxBresenham(x0, y0, x1, y1), c, o); return api; },
      polyline: (pts, c, o = {}) => {
        if (!Array.isArray(pts) || pts.length < 2) return api;
        const all = [];
        const n = o.closed ? pts.length : pts.length - 1;
        for (let i = 0; i < n; i++) {
          const a = pts[i], b = pts[(i + 1) % pts.length];
          const seg = pxBresenham(a[0], a[1], b[0], b[1]);
          for (let j = i > 0 ? 1 : 0; j < seg.length; j++) all.push(seg[j]);
        }
        drawPts(all, c, { pixelPerfect: true, ...o });
        return api;
      },
      bezier: (p0, p1, p2, p3OrCol, maybeCol, maybeOpts) => {
        const isCubic = Array.isArray(p3OrCol);
        const p3 = isCubic ? p3OrCol : null;
        const col = isCubic ? maybeCol : p3OrCol;
        const o = (isCubic ? maybeOpts : maybeCol) || {};
        const steps = Math.max(12, Math.round(Math.hypot(p2[0] - p0[0], p2[1] - p0[1]) * 3));
        const pts = [];
        for (let i = 0; i <= steps; i++) {
          const t = i / steps, u = 1 - t;
          const x = isCubic
            ? u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0]
            : u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0];
          const y = isCubic
            ? u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]
            : u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1];
          const ix = Math.round(x), iy = Math.round(y);
          if (!pts.length || pts[pts.length - 1][0] !== ix || pts[pts.length - 1][1] !== iy) pts.push([ix, iy]);
        }
        drawPts(pts, col, { pixelPerfect: true, ...o });
        return api;
      },
      rect: (x, y, w, h, fill, stroke) => {
        if (fill && typeof fill === 'object' && !Array.isArray(fill)) { stroke = fill.stroke; fill = fill.fill ?? fill.color; }
        const ix = Math.round(x), iy = Math.round(y), iw = Math.round(w), ih = Math.round(h);
        if (iw <= 0 || ih <= 0) return api;
        if (fill !== null && fill !== undefined) {
          const fc = resolveCol(fill);
          for (let py = 0; py < ih; py++) for (let px = 0; px < iw; px++) setPx(ix + px, iy + py, fc);
        }
        if (stroke !== null && stroke !== undefined) {
          const sc = resolveCol(stroke);
          for (let px = 0; px < iw; px++) { setPx(ix + px, iy, sc); setPx(ix + px, iy + ih - 1, sc); }
          for (let py = 0; py < ih; py++) { setPx(ix, iy + py, sc); setPx(ix + iw - 1, iy + py, sc); }
        }
        return api;
      },
      roundRect: (x, y, w, h, r, fill, stroke) => {
        if (fill && typeof fill === 'object' && !Array.isArray(fill)) { stroke = fill.stroke; fill = fill.fill ?? fill.color; }
        const ix = Math.round(x), iy = Math.round(y), iw = Math.round(w), ih = Math.round(h);
        const rr = Math.max(0, Math.min(Math.floor(Math.min(iw, ih) / 2), Math.round(r ?? 1)));
        const inside = (px, py) => {
          const dx = px < rr ? rr - px : px >= iw - rr ? px - (iw - 1 - rr) : 0;
          const dy = py < rr ? rr - py : py >= ih - rr ? py - (ih - 1 - rr) : 0;
          return dx + dy <= rr;
        };
        const fc = fill != null ? resolveCol(fill) : null;
        const sc = stroke != null ? resolveCol(stroke) : null;
        for (let py = 0; py < ih; py++) {
          for (let px = 0; px < iw; px++) {
            if (!inside(px, py)) continue;
            const isEdge = px === 0 || py === 0 || px === iw - 1 || py === ih - 1 || !inside(px - 1, py) || !inside(px + 1, py) || !inside(px, py - 1) || !inside(px, py + 1);
            if (isEdge && sc) setPx(ix + px, iy + py, sc);
            else if (fc) setPx(ix + px, iy + py, fc);
          }
        }
        return api;
      },
      ellipse: (cx, cy, rx, ry, fill, stroke) => {
        if (fill && typeof fill === 'object' && !Array.isArray(fill)) { stroke = fill.stroke; fill = fill.fill ?? fill.color; }
        const icx = Math.round(cx), icy = Math.round(cy);
        const irx = Math.max(0, Math.round(rx)), iry = Math.max(0, Math.round(ry));
        const ax = irx + 0.35, ay = iry + 0.35;
        const inside = (dx, dy) => (dx * dx) / (ax * ax) + (dy * dy) / (ay * ay) <= 1;
        const fc = fill != null ? resolveCol(fill) : null;
        const sc = stroke != null ? resolveCol(stroke) : null;
        for (let dy = -iry; dy <= iry; dy++) {
          for (let dx = -irx; dx <= irx; dx++) {
            if (!inside(dx, dy)) continue;
            const isEdge = !inside(dx - 1, dy) || !inside(dx + 1, dy) || !inside(dx, dy - 1) || !inside(dx, dy + 1);
            if (isEdge && sc) setPx(icx + dx, icy + dy, sc);
            else if (fc) setPx(icx + dx, icy + dy, fc);
          }
        }
        return api;
      },
      circle: (cx, cy, r, fill, stroke) => api.ellipse(cx, cy, r, r, fill, stroke),
      poly: (pts, fill, stroke) => {
        if (fill && typeof fill === 'object' && !Array.isArray(fill)) { stroke = fill.stroke; fill = fill.fill ?? fill.color; }
        if (!Array.isArray(pts) || pts.length < 3) return api;
        let minY = Infinity, maxY = -Infinity;
        for (const p of pts) { if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1]; }
        const y0 = Math.floor(minY), y1 = Math.ceil(maxY);
        if (fill != null) {
          const fc = resolveCol(fill);
          for (let y = y0; y <= y1; y++) {
            const sy = y + 0.5;
            const xs = [];
            for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
              const yi = pts[i][1], yj = pts[j][1];
              if ((yi > sy) !== (yj > sy)) {
                xs.push(pts[j][0] + ((sy - yj) * (pts[i][0] - pts[j][0])) / (yi - yj));
              }
            }
            xs.sort((a, b) => a - b);
            for (let k = 0; k + 1 < xs.length; k += 2) {
              const xStart = Math.ceil(xs[k] - 0.5);
              const xEnd = Math.floor(xs[k + 1] - 0.5);
              for (let x = xStart; x <= xEnd; x++) setPx(x, y, fc);
            }
          }
        }
        if (stroke != null) api.polyline(pts, stroke, { closed: true, pixelPerfect: true });
        return api;
      },
      flood: (sx, sy, fill) => {
        const fc = resolveCol(fill);
        const start = getPx(sx, sy);
        if (start[0] === fc[0] && start[1] === fc[1] && start[2] === fc[2] && start[3] === fc[3]) return api;
        const gx0 = Math.round(sx) + ox, gy0 = Math.round(sy) + oy;
        const [cx0, cy0, cw, ch] = clip;
        if (gx0 < cx0 || gy0 < cy0 || gx0 >= cx0 + cw || gy0 >= cy0 + ch) return api;
        const d = ensure();
        const seen = new Uint8Array(W * H);
        const stack = [gx0, gy0];
        while (stack.length) {
          const y = stack.pop(), x = stack.pop();
          if (x < cx0 || y < cy0 || x >= cx0 + cw || y >= cy0 + ch || x < 0 || y < 0 || x >= W || y >= H) continue;
          const idx = y * W + x;
          if (seen[idx]) continue;
          const i = idx * 4;
          if (d[i] !== start[0] || d[i + 1] !== start[1] || d[i + 2] !== start[2] || d[i + 3] !== start[3]) continue;
          seen[idx] = 1;
          d[i] = fc[0]; d[i + 1] = fc[1]; d[i + 2] = fc[2]; d[i + 3] = fc[3];
          dirty = true;
          stack.push(x + 1, y, x - 1, y, x, y + 1, x, y - 1);
        }
        return api;
      },
      dither: (...args) => {
        let rect, colA, colB, opts;
        if (typeof args[0] === 'number' && typeof args[1] === 'number' && typeof args[2] === 'number' && typeof args[3] === 'number') {
          rect = [args[0], args[1], args[2], args[3]];
          colA = args[4]; colB = args[5]; opts = args[6] || {};
        } else {
          [rect, colA, colB, opts = {}] = args;
        }
        const isMulti = Array.isArray(colA) && colA.length >= 2 && (typeof colA[0] === 'string' || typeof colA[0] === 'number');
        const o = isMulti ? (colB && typeof colB === 'object' ? colB : {}) : (opts || {});
        const stops = isMulti ? colA.map(resolveCol) : [resolveCol(colA), resolveCol(colB)];
        const [rx, ry, rw, rh] = Array.isArray(rect) ? rect.map(Math.round) : [0, 0, W, H];
        const mode = String(o.pattern ?? o.mode ?? 'bayer4');
        const dir = String(o.dir ?? 'v');
        const onlyOpaque = Boolean(o.onlyOpaque ?? o.mask);
        const cx = o.cx ?? rx + rw * 0.5, cy = o.cy ?? ry + rh * 0.5;
        const maxR = Math.max(1, o.radius ?? Math.hypot(rw * 0.5, rh * 0.5));
        const bayerVal = (x, y) => {
          if (mode === 'bayer2') return (BAYER_2[(y & 1) * 2 + (x & 1)] + 0.5) / 4;
          if (mode === 'bayer8') return (BAYER_8[(y & 7) * 8 + (x & 7)] + 0.5) / 64;
          if (mode === 'checker') return ((x + y) & 1) ? 0.75 : 0.25;
          if (mode === 'horiz') return (y & 1) ? 0.72 : 0.28;
          if (mode === 'vert') return (x & 1) ? 0.72 : 0.28;
          return (BAYER_4[(y & 3) * 4 + (x & 3)] + 0.5) / 16;
        };
        const segs = stops.length - 1;
        for (let py = 0; py < rh; py++) {
          for (let px = 0; px < rw; px++) {
            const x = rx + px, y = ry + py;
            if (onlyOpaque && getPx(x, y)[3] < 128) continue;
            let t = dir === 'h' ? px / Math.max(1, rw - 1)
              : dir === 'diag' ? (px / Math.max(1, rw - 1) + py / Math.max(1, rh - 1)) * 0.5
              : (dir === 'radial' || dir === 'r') ? clamp(Math.hypot(x - cx, y - cy) / maxR)
              : py / Math.max(1, rh - 1);
            if (o.t0 !== undefined || o.t1 !== undefined) {
              const a = Number(o.t0 ?? 0), b = Number(o.t1 ?? 1);
              t = clamp((t - a) / Math.max(1e-4, b - a));
            }
            const scaled = clamp(t) * segs;
            const idx = Math.min(segs - 1, Math.floor(scaled));
            const frac = scaled - idx;
            const c = frac > bayerVal(x + ox, y + oy) ? stops[idx + 1] : stops[idx];
            if (c[3] > 0) setPx(x, y, c, Boolean(o.blend));
          }
        }
        return api;
      },
      outline: (colorOrOpts = {}) => {
        const o = typeof colorOrOpts === 'string' || typeof colorOrOpts === 'number'
          ? { color: colorOrOpts, mode: 'outer' }
          : (colorOrOpts || {});
        const mode = String(o.mode ?? (o.selout ? 'selout' : 'outer'));
        const connect = Number(o.connect ?? 4);
        const light = Array.isArray(o.light) ? o.light : [-1, -1];
        const llen = Math.hypot(light[0], light[1]) || 1;
        const lx = light[0] / llen, ly = light[1] / llen;
        const [cx0, cy0, cw, ch] = o.rect ? o.rect.map(Math.round) : clip;
        const x0 = Math.max(0, cx0), y0 = Math.max(0, cy0);
        const x1 = Math.min(W, cx0 + cw), y1 = Math.min(H, cy0 + ch);
        const d = ensure();
        const snap = new Uint8ClampedArray(d);
        const dirs = connect === 8
          ? [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]
          : [[-1, 0], [1, 0], [0, -1], [0, 1]];
        const fixedCol = o.color != null ? resolveCol(o.color) : null;
        const darkFactor = clamp(o.darkness ?? o.shadowShift ?? 0.52, 0.15, 0.85);
        const shadowHue = o.shadowHue ?? 250;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = (y * W + x) * 4;
            const isOpaque = snap[idx + 3] >= 128;
            if (mode === 'inner') {
              if (!isOpaque) continue;
              let touchesClear = false;
              for (const [dx, dy] of dirs) {
                const nx = x + dx, ny = y + dy;
                if (nx < x0 || ny < y0 || nx >= x1 || ny >= y1 || snap[(ny * W + nx) * 4 + 3] < 128) { touchesClear = true; break; }
              }
              if (!touchesClear) continue;
              const col = fixedCol ?? (() => {
                const [h, s, l] = pxRgbToHsl(snap[idx], snap[idx + 1], snap[idx + 2]);
                return [...pxHslToRgb(pxHueToward(h, shadowHue, 0.3), clamp(s + 0.08, 0, 0.95), clamp(l * (1 - darkFactor), 0.06, 0.65)), 255];
              })();
              d[idx] = col[0]; d[idx + 1] = col[1]; d[idx + 2] = col[2]; d[idx + 3] = col[3];
              dirty = true;
            } else {
              if (isOpaque) continue;
              let nr = 0, ng = 0, nb = 0, cnt = 0, ndx = 0, ndy = 0;
              for (const [dx, dy] of dirs) {
                const nx = x + dx, ny = y + dy;
                if (nx >= x0 && ny >= y0 && nx < x1 && ny < y1) {
                  const ni = (ny * W + nx) * 4;
                  if (snap[ni + 3] >= 128) {
                    nr += snap[ni]; ng += snap[ni + 1]; nb += snap[ni + 2];
                    ndx -= dx; ndy -= dy; cnt++;
                  }
                }
              }
              if (!cnt) continue;
              let col = fixedCol;
              if (mode === 'selout' || !col) {
                const ar = nr / cnt, ag = ng / cnt, ab = nb / cnt;
                const [h, s, l] = pxRgbToHsl(ar, ag, ab);
                const nl = Math.hypot(ndx, ndy) || 1;
                const lit = clamp(((ndx / nl) * lx + (ndy / nl) * ly) * 0.5 + 0.5);
                const drop = darkFactor * (1.12 - lit * 0.42);
                const nh = pxHueToward(h, shadowHue, 0.36 - lit * 0.14);
                const rgb = pxHslToRgb(nh, clamp(s + 0.10, 0.08, 0.94), clamp(l * (1 - drop), 0.07, 0.62));
                col = lockPalette && palRgba ? pxNearestColor(rgb[0], rgb[1], rgb[2], palRgba) : [rgb[0], rgb[1], rgb[2], 255];
              }
              d[idx] = col[0]; d[idx + 1] = col[1]; d[idx + 2] = col[2]; d[idx + 3] = col[3];
              dirty = true;
            }
          }
        }
        return api;
      },
      bevel: (o = {}) => {
        const [cx0, cy0, cw, ch] = o.rect ? o.rect.map(Math.round) : clip;
        const x0 = Math.max(0, cx0), y0 = Math.max(0, cy0);
        const x1 = Math.min(W, cx0 + cw), y1 = Math.min(H, cy0 + ch);
        const d = ensure();
        const snap = new Uint8ClampedArray(d);
        const litCol = o.light ? resolveCol(o.light) : null;
        const shdCol = o.dark ? resolveCol(o.dark) : null;
        const str = clamp(o.strength ?? 0.24, 0.05, 0.7);
        const opaqueAt = (x, y) => x >= x0 && y >= y0 && x < x1 && y < y1 && snap[(y * W + x) * 4 + 3] >= 128;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            if (!opaqueAt(x, y)) continue;
            const i = (y * W + x) * 4;
            const topOrLeftOpen = !opaqueAt(x, y - 1) || !opaqueAt(x - 1, y);
            const botOrRightOpen = !opaqueAt(x, y + 1) || !opaqueAt(x + 1, y);
            if (topOrLeftOpen && !botOrRightOpen) {
              const rgb = litCol ?? (() => {
                const [h, s, l] = pxRgbToHsl(snap[i], snap[i + 1], snap[i + 2]);
                return pxHslToRgb(pxHueToward(h, 54, 0.25), clamp(s - 0.05, 0, 1), clamp(l + str, 0, 0.96));
              })();
              const q = lockPalette && palRgba ? pxNearestColor(rgb[0], rgb[1], rgb[2], palRgba) : rgb;
              d[i] = q[0]; d[i + 1] = q[1]; d[i + 2] = q[2]; dirty = true;
            } else if (botOrRightOpen && !topOrLeftOpen) {
              const rgb = shdCol ?? (() => {
                const [h, s, l] = pxRgbToHsl(snap[i], snap[i + 1], snap[i + 2]);
                return pxHslToRgb(pxHueToward(h, 248, 0.28), clamp(s + 0.08, 0, 1), clamp(l - str, 0.06, 0.92));
              })();
              const q = lockPalette && palRgba ? pxNearestColor(rgb[0], rgb[1], rgb[2], palRgba) : rgb;
              d[i] = q[0]; d[i + 1] = q[1]; d[i + 2] = q[2]; dirty = true;
            }
          }
        }
        return api;
      },
      glow: (cx, cy, r, col, o = {}) => {
        const icx = Math.round(cx), icy = Math.round(cy), ir = Math.max(1, Math.round(r));
        const rgba = resolveCol(col);
        const mode = String(o.pattern ?? o.mode ?? 'bayer4');
        const strength = clamp(o.strength ?? 0.85, 0.1, 1);
        for (let dy = -ir; dy <= ir; dy++) {
          for (let dx = -ir; dx <= ir; dx++) {
            const dist = Math.hypot(dx, dy) / ir;
            if (dist > 1) continue;
            const falloff = (1 - dist) * (1 - dist) * strength;
            const gx = icx + dx + ox, gy = icy + dy + oy;
            const thresh = mode === 'bayer2' ? (BAYER_2[(gy & 1) * 2 + (gx & 1)] + 0.5) / 4 : (BAYER_4[(gy & 3) * 4 + (gx & 3)] + 0.5) / 16;
            if (falloff > thresh) setPx(icx + dx, icy + dy, rgba, Boolean(o.blend));
          }
        }
        return api;
      },
      quantize: (pal, o = {}) => {
        const qPal = pxResolvePalette(pal) ?? palRgba;
        if (!qPal || !qPal.length) return api;
        const [cx0, cy0, cw, ch] = o.rect ? o.rect.map(Math.round) : clip;
        const d = ensure();
        const ditherMode = String(o.dither ?? 'none');
        const spread = clamp(o.strength ?? 0.16, 0, 0.5) * 255;
        for (let y = Math.max(0, cy0); y < Math.min(H, cy0 + ch); y++) {
          for (let x = Math.max(0, cx0); x < Math.min(W, cx0 + cw); x++) {
            const i = (y * W + x) * 4;
            if (d[i + 3] < 128) { d[i + 3] = 0; continue; }
            let off = 0;
            if (ditherMode === 'bayer4') off = ((BAYER_4[(y & 3) * 4 + (x & 3)] + 0.5) / 16 - 0.5) * spread;
            else if (ditherMode === 'bayer2') off = ((BAYER_2[(y & 1) * 2 + (x & 1)] + 0.5) / 4 - 0.5) * spread;
            const c = pxNearestColor(clamp(d[i] + off, 0, 255), clamp(d[i + 1] + off, 0, 255), clamp(d[i + 2] + off, 0, 255), qPal);
            d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = 255;
            dirty = true;
          }
        }
        return api;
      },
      replace: (fromCol, toCol, o = {}) => {
        const fc = parseColor(fromCol), tc = resolveCol(toCol);
        const tol = Number(o.tolerance ?? 6);
        const [cx0, cy0, cw, ch] = o.rect ? o.rect.map(Math.round) : clip;
        const d = ensure();
        for (let y = Math.max(0, cy0); y < Math.min(H, cy0 + ch); y++) {
          for (let x = Math.max(0, cx0); x < Math.min(W, cx0 + cw); x++) {
            const i = (y * W + x) * 4;
            if (d[i + 3] < 128) continue;
            if (Math.abs(d[i] - fc[0]) <= tol && Math.abs(d[i + 1] - fc[1]) <= tol && Math.abs(d[i + 2] - fc[2]) <= tol) {
              d[i] = tc[0]; d[i + 1] = tc[1]; d[i + 2] = tc[2]; d[i + 3] = tc[3];
              dirty = true;
            }
          }
        }
        return api;
      },
      swap: (map, o = {}) => {
        if (!map || typeof map !== 'object') return api;
        const pairs = Object.entries(map).map(([k, v]) => [parseColor(k), resolveCol(v)]);
        const tol = Number(o.tolerance ?? 6);
        const [cx0, cy0, cw, ch] = o.rect ? o.rect.map(Math.round) : clip;
        const d = ensure();
        for (let y = Math.max(0, cy0); y < Math.min(H, cy0 + ch); y++) {
          for (let x = Math.max(0, cx0); x < Math.min(W, cx0 + cw); x++) {
            const i = (y * W + x) * 4;
            if (d[i + 3] < 128) continue;
            for (const [fc, tc] of pairs) {
              if (Math.abs(d[i] - fc[0]) <= tol && Math.abs(d[i + 1] - fc[1]) <= tol && Math.abs(d[i + 2] - fc[2]) <= tol) {
                d[i] = tc[0]; d[i + 1] = tc[1]; d[i + 2] = tc[2]; d[i + 3] = tc[3];
                dirty = true;
                break;
              }
            }
          }
        }
        return api;
      },
      sprite: (x, y, rows, legend = {}, o = {}) => {
        const list = typeof rows === 'string' ? rows.replace(/^\n|\n$/g, '').split('\n') : Array.isArray(rows) ? rows : [];
        if (!list.length) return api;
        const sc = Math.max(1, Math.round(o.scale ?? 1));
        const flipX = Boolean(o.flipX), flipY = Boolean(o.flipY);
        const h = list.length;
        const w = list.reduce((m, r) => Math.max(m, String(r).length), 0);
        const cache = new Map();
        for (let ry = 0; ry < h; ry++) {
          const line = String(list[flipY ? h - 1 - ry : ry]);
          for (let rx = 0; rx < line.length; rx++) {
            const ch = line[flipX ? w - 1 - rx : rx];
            if (!ch || ch === '.' || ch === ' ') continue;
            const raw = legend[ch];
            if (raw === undefined || raw === null) continue;
            let col = cache.get(ch);
            if (!col) { col = resolveCol(raw); cache.set(ch, col); }
            if (col[3] <= 0) continue;
            if (sc === 1) setPx(x + rx, y + ry, col, Boolean(o.blend));
            else {
              for (let dy = 0; dy < sc; dy++)
                for (let dx = 0; dx < sc; dx++) setPx(x + rx * sc + dx, y + ry * sc + dy, col, Boolean(o.blend));
            }
          }
        }
        return api;
      },
      nineSlice: (x, y, w, h, o = {}) => {
        const ix = Math.round(x), iy = Math.round(y), iw = Math.round(w), ih = Math.round(h);
        if (iw < 6 || ih < 6) return api;
        const bg = o.fill ?? o.bg ?? '#242942';
        const outer = o.border ?? o.borderOuter ?? '#12131f';
        const inner = o.borderInner ?? o.innerLight ?? '#4e5d88';
        const hi = o.innerLight ?? o.highlight ?? '#8da4d0';
        const sh = o.innerShadow ?? o.shadow ?? '#1a1e33';
        const cornerIsColor = typeof o.corner === 'string' && /^#|^rgb/i.test(o.corner);
        const cornerStyle = cornerIsColor ? 'ornate' : String(o.corner ?? 'cut');
        const r = cornerStyle === 'square' ? 0 : cornerStyle === 'round' ? 2 : 1;
        api.roundRect(ix, iy, iw, ih, r, bg, outer);
        api.roundRect(ix + 1, iy + 1, iw - 2, ih - 2, Math.max(0, r - 1), bg, inner);
        const hiCol = resolveCol(hi), shCol = resolveCol(sh);
        const accCol = cornerIsColor ? resolveCol(o.corner) : (o.accent ? resolveCol(o.accent) : hiCol);
        for (let px = ix + 2; px < ix + iw - 2; px++) { setPx(px, iy + 1, hiCol); setPx(px, iy + ih - 2, shCol); }
        for (let py = iy + 2; py < iy + ih - 2; py++) { setPx(ix + 1, py, hiCol); setPx(ix + iw - 2, py, shCol); }
        if (o.bgShadow || o.bevel) {
          const bs = resolveCol(o.bgShadow ?? sh);
          for (let px = ix + 2; px < ix + iw - 2; px++) setPx(px, iy + 2, bs);
        }
        if (cornerStyle === 'ornate' && iw >= 12 && ih >= 12) {
          for (const [cx, cy] of [[ix + 2, iy + 2], [ix + iw - 3, iy + 2], [ix + 2, iy + ih - 3], [ix + iw - 3, iy + ih - 3]]) {
            setPx(cx, cy, accCol);
          }
        }
        return api;
      },
      tileFill: (kindOrOpts, rect, o = {}) => {
        let kind = kindOrOpts;
        if (kindOrOpts && typeof kindOrOpts === 'object' && !Array.isArray(kindOrOpts)) {
          o = kindOrOpts;
          kind = o.kind ?? o.type ?? 'stone';
          rect = o.rect ?? [0, 0, W, H];
        } else if (rect && !Array.isArray(rect) && typeof rect === 'object') {
          o = rect;
          rect = o.rect ?? [0, 0, W, H];
        }
        const [rx, ry, rw, rh] = Array.isArray(rect) ? rect.map(Math.round) : [0, 0, W, H];
        const k = String(kind ?? 'stone').toLowerCase();
        const r = rng(((o.seed ?? seed) * 2654435761 + rw * 31 + rh * 17) >>> 0);
        const defaults = {
          grass: ['#265c42', '#3e8948', '#63c74d', '#a8ca58'],
          stone: ['#262b44', '#43527a', '#68799c', '#9eb0cf'],
          brick: ['#341c27', '#7a3b3b', '#a84f44', '#d47c5e'],
          wood: ['#3a221c', '#6e422e', '#945d3c', '#bd8557'],
          water: ['#1b3766', '#2b5ea3', '#4998d6', '#9ce6f7'],
          sand: ['#9e7648', '#c9a063', '#e3c383', '#f5e1ad'],
          roof: ['#2e2438', '#523b59', '#7a526e', '#a8778c'],
        };
        const pal = (Array.isArray(o.colors) && o.colors.length >= 2 ? o.colors : (defaults[k] ?? defaults.stone)).map(resolveCol);
        const c0 = pal[0], c1 = pal[Math.min(1, pal.length - 1)], c2 = pal[Math.min(2, pal.length - 1)], c3 = pal[pal.length - 1];
        const hash = (a, b) => {
          let h = Math.imul(a ^ 0x9e3779b1, 0x85ebca6b) ^ Math.imul(b ^ 0xc2b2ae35, 0x27d4eb2f) ^ (o.seed ?? seed);
          h = Math.imul(h ^ (h >>> 15), 0x735a2d97);
          return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
        };
        const bw = Math.max(4, Math.round(o.blockW ?? (k === 'wood' ? 16 : 8)));
        const bh = Math.max(3, Math.round(o.blockH ?? (k === 'brick' ? 4 : k === 'wood' ? 4 : 6)));
        const phase = Math.round(o.phase ?? 0);
        for (let py = 0; py < rh; py++) {
          for (let px = 0; px < rw; px++) {
            const x = rx + px, y = ry + py;
            if (k === 'brick' || k === 'stone' || k === 'roof') {
              const row = Math.floor(py / bh);
              const shift = (row & 1) ? Math.floor(bw / 2) : 0;
              const bx = (px + shift) % bw;
              const by = py % bh;
              const colIdx = Math.floor((px + shift) / bw);
              const v = hash(colIdx % Math.max(1, Math.round(rw / bw)), row % Math.max(1, Math.round(rh / bh)));
              const isMortar = by === bh - 1 || bx === bw - 1 || (k === 'stone' && ((bx === 0 && by === 0) || (bx === bw - 2 && by === bh - 2)));
              const isRoofWave = k === 'roof' && by === bh - 1 && (bx === 0 || bx === bw - 1);
              if (isMortar && !isRoofWave) setPx(x, y, c0);
              else if (by === 0 && bx > 0 && bx < bw - 1) setPx(x, y, v > 0.45 ? c3 : c2);
              else if (by === bh - 2 || bx === bw - 2) setPx(x, y, c1);
              else setPx(x, y, v > 0.65 ? c2 : v < 0.25 ? c1 : (pal.length > 2 ? c2 : c1));
            } else if (k === 'wood') {
              const plank = Math.floor(py / bh);
              const by = py % bh;
              const seamX = (Math.floor(hash(plank, 3) * rw) + px) % Math.max(8, bw * 2);
              if (by === bh - 1 || seamX === 0) setPx(x, y, c0);
              else if (by === 0) setPx(x, y, c3);
              else {
                const grain = hash(Math.floor(px / 3) % Math.max(1, Math.floor(rw / 3)), py);
                setPx(x, y, grain > 0.72 ? c2 : grain < 0.22 ? c1 : c2);
              }
            } else if (k === 'water') {
              const wx = (px + phase) % Math.max(1, rw);
              const wave = Math.sin((wx / Math.max(4, bw)) * Math.PI * 2 + Math.floor(py / 3) * 1.7);
              const band = (py + Math.round(wave)) % 6;
              if (band === 0 && (wx % 7) < 4) setPx(x, y, c3);
              else if (band === 1 || band === 2) setPx(x, y, c2);
              else if (band === 4 && ((px + py) & 1)) setPx(x, y, c0);
              else setPx(x, y, c1);
            } else if (k === 'grass') {
              // Soft periodic cluster patches (zero 1px static confetti)
              const angX = (px / Math.max(1, rw)) * Math.PI * 2;
              const angY = (py / Math.max(1, rh)) * Math.PI * 2;
              const patch = Math.sin(angX * 2 + 0.6) * Math.cos(angY * 2 - 0.4)
                + 0.55 * Math.sin(angX * 3 - angY * 2 + 1.3)
                + 0.35 * Math.cos(angX * 4 + angY * 3 - 0.8);
              const bayer = ((BAYER_4[(py & 3) * 4 + (px & 3)] + 0.5) / 16 - 0.5) * 0.25;
              setPx(x, y, (patch + bayer) > 0.55 ? c2 : (patch + bayer) < -0.55 ? c0 : c1);
            } else {
              const v = hash(px % Math.max(1, rw), py % Math.max(1, rh));
              setPx(x, y, v > 0.84 ? c3 : v > 0.42 ? c2 : v > 0.14 ? c1 : c0);
            }
          }
        }
        if (k === 'grass' && o.tufts !== false) {
          const nTufts = Math.max(2, Math.round((rw * rh) / 72));
          for (let i = 0; i < nTufts; i++) {
            const tx = rx + Math.floor(r() * rw);
            const ty = ry + Math.floor(r() * rh);
            setPx(tx, ty, c0);
            setPx(tx + 1, ty, c0);
            setPx(tx, ty - 1, c2);
            setPx(tx - 1, ty - 1, c3);
            setPx(tx + 1, ty - 1, c2);
            setPx(tx + 2, ty - 2, c3);
            if (o.flowers && i % 5 === 0) setPx(tx, ty - 2, resolveCol(o.flowerColor ?? '#ffe066'));
          }
        }
        return api;
      },
      sheet: (o = {}) => {
        const fsArr = Array.isArray(o.frameSize) ? o.frameSize : Array.isArray(o.size) ? o.size : null;
        const fw = Math.max(4, Math.round(fsArr ? fsArr[0] : (o.frameW ?? o.w ?? 16)));
        const fh = Math.max(4, Math.round(fsArr ? fsArr[1] : (o.frameH ?? o.h ?? fw)));
        const pad = Math.max(0, Math.round(o.padding ?? 0));
        const cols = Math.max(1, Math.round(o.cols ?? Math.floor((W + pad) / (fw + pad))));
        const rows = Math.max(1, Math.round(o.rows ?? Math.floor((H + pad) / (fh + pad))));
        const meta = { frameSize: [fw, fh], cols, rows, padding: pad, frames: [], animations: {} };
        const frameMap = new Map();
        const syncMeta = () => {
          if (!sheetMeta) return;
          sheetMeta.frameSize = meta.frameSize;
          sheetMeta.cols = meta.cols;
          sheetMeta.rows = meta.rows;
          sheetMeta.padding = meta.padding;
          sheetMeta.frames = [...frameMap.values()].sort((a, b) => a.index - b.index);
          sheetMeta.animations = { ...meta.animations };
        };
        const sh = {
          cols,
          rows,
          frameW: fw,
          frameH: fh,
          frame: (idxOrCol, rowOrFn, maybeFn) => {
            const hasRow = typeof rowOrFn === 'number';
            const col = hasRow ? idxOrCol : idxOrCol % cols;
            const row = hasRow ? rowOrFn : Math.floor(idxOrCol / cols);
            const fn = hasRow ? maybeFn : rowOrFn;
            const index = row * cols + col;
            const fx = col * (fw + pad), fy = row * (fh + pad);
            frameMap.set(index, { index, col, row, x: fx, y: fy, w: fw, h: fh });
            const prevOx = ox, prevOy = oy, prevClip = [...clip], prevMirror = mirrorCfg;
            ox = fx; oy = fy; clip = [fx, fy, fw, fh]; mirrorCfg = null;
            try {
              if (typeof fn === 'function') fn(api, { index, col, row, x: fx, y: fy, w: fw, h: fh });
            } finally {
              ox = prevOx; oy = prevOy; clip = prevClip; mirrorCfg = prevMirror;
            }
            syncMeta();
            return sh;
          },
          anim: (name, frames, fps = 8) => {
            meta.animations[String(name)] = { frames: Array.isArray(frames) ? frames.map(Number) : [], fps: Number(fps) || 8 };
            syncMeta();
            return sh;
          },
          meta: () => ({ ...meta, frames: [...frameMap.values()].sort((a, b) => a.index - b.index) }),
        };
        syncMeta();
        return sh;
      },
      /**
       * Billowing multi-value pixel-art cumulus clouds with flat shadowed bases, clustered cushions, 1px sunlit rims, and trailing wisps.
       */
      clouds(puffsOrOpts = {}, maybeOpts = {}) {
        const spec = Array.isArray(puffsOrOpts) ? { ...maybeOpts, puffs: puffsOrOpts } : { ...(puffsOrOpts || {}), ...maybeOpts };
        const crnd = rng(((Number(spec.seed ?? seed) * 2654435761) + 17) >>> 0);
        const ramp = (Array.isArray(spec.ramp) && spec.ramp.length >= 2 ? spec.ramp : ['#69789c', '#9eb1cf', '#dce8f6', '#ffffff']).map(resolveCol);
        while (ramp.length < 4) ramp.push(ramp[ramp.length - 1]);
        const cDeep = ramp[0], cMid = ramp[1], cLit = ramp[ramp.length - 2], cRim = ramp[ramp.length - 1];
        const lx = spec.light === 'right' || (Array.isArray(spec.light) && spec.light[0] > 0) ? 1 : -1;

        let puffs = Array.isArray(spec.puffs) ? spec.puffs.map((p) => [Number(p[0]), Number(p[1]), Number(p[2] ?? 14)]) : null;
        const baseY = spec.baseY !== undefined ? Math.round(Number(spec.baseY)) : null;
        if (!puffs) {
          const cx0 = Math.round(Number(spec.x ?? (Array.isArray(spec.at) ? spec.at[0] : W * 0.5)));
          const cy0 = Math.round(Number(spec.y ?? (Array.isArray(spec.at) ? spec.at[1] : H * 0.26)));
          const rad = Math.max(6, Math.round(Number(spec.radius ?? spec.w ?? 26)));
          puffs = [[cx0, cy0 - Math.round(rad * 0.28), Math.round(rad * 0.62)]];
          const nLobes = Math.max(4, Math.round(Number(spec.lobes ?? 6)));
          for (let i = 0; i < nLobes; i++) {
            const t = (i / (nLobes - 1)) * 2 - 1;
            const px = cx0 + Math.round(t * rad * 1.18 + (crnd() - 0.5) * rad * 0.22);
            const py = cy0 + Math.round(Math.abs(t) * rad * 0.26 - (1 - t * t) * rad * 0.18 + (crnd() - 0.5) * 3);
            const pr = Math.max(4, Math.round(rad * (0.34 + (1 - Math.abs(t) * 0.55) * 0.32)));
            puffs.push([px, py, pr]);
          }
        }
        const flatY = baseY ?? Math.round(Math.max(...puffs.map((p) => p[1] + p[2] * 0.68)));
        let minX = W, maxX = 0, minY = H;
        for (const [px, py, pr] of puffs) {
          minX = Math.min(minX, px - pr - 2);
          maxX = Math.max(maxX, px + pr + 2);
          minY = Math.min(minY, py - pr - 2);
        }
        minX = Math.max(0, Math.floor(minX));
        maxX = Math.min(W - 1, Math.ceil(maxX));
        minY = Math.max(0, Math.floor(minY));
        const maxY = Math.min(H - 1, flatY);

        // Build clean binary mask of cloud silhouette
        const mw = maxX - minX + 1, mh = maxY - minY + 1;
        if (mw <= 0 || mh <= 0) return api;
        const mask = new Uint8Array(mw * mh);
        for (let y = minY; y <= maxY; y++) {
          for (let x = minX; x <= maxX; x++) {
            for (const [px, py, pr] of puffs) {
              const dx = x - px, dy = (y - py) * 1.08;
              if (dx * dx + dy * dy <= pr * pr) {
                mask[(y - minY) * mw + (x - minX)] = 1;
                break;
              }
            }
          }
        }
        // Shade interior into crisp clustered pixel cushions + 1px sunlit upper rim
        for (let y = minY; y <= maxY; y++) {
          for (let x = minX; x <= maxX; x++) {
            const mi = (y - minY) * mw + (x - minX);
            if (!mask[mi]) continue;
            const openUp = y === minY || !mask[mi - mw];
            const openSide = (lx < 0 ? (x === minX || !mask[mi - 1]) : (x === maxX || !mask[mi + 1]));
            const distBase = maxY - y;
            let bestLight = -1;
            for (const [px, py, pr] of puffs) {
              const dx = x - px, dy = y - py;
              if (dx * dx + dy * dy <= (pr + 1) * (pr + 1)) {
                const l = ((-dy / Math.max(1, pr)) * 0.72 + ((dx * lx) / Math.max(1, pr)) * 0.45);
                if (l > bestLight) bestLight = l;
              }
            }
            let col;
            if ((openUp && bestLight > -0.1) || (openSide && openUp)) col = cRim;
            else if (distBase <= 2 || bestLight < -0.32) col = cDeep;
            else if (distBase <= 5 || bestLight < 0.08) col = cMid;
            else col = cLit;
            putRaw(ox + x, oy + y, col, false);
          }
        }
        // Optional crisp 1-2px horizontal trailing wind wisps along cloud base
        if (spec.wisps !== false) {
          const wCount = Number(spec.wisps ?? 3);
          for (let w = 0; w < wCount; w++) {
            const wy = maxY - Math.floor(crnd() * 3);
            const wx = (w % 2 === 0 ? minX - 3 - Math.floor(crnd() * 8) : maxX + 2 + Math.floor(crnd() * 6));
            const wl = 4 + Math.floor(crnd() * 9);
            for (let k = 0; k < wl; k++) putRaw(ox + wx + k, oy + wy, w % 2 === 0 ? cMid : cDeep, false);
          }
        }
        dirty = true;
        return api;
      },
      /**
       * Faceted pixel-art rock cliffs, mesas & coastal crags with planar light/shadow columns, stepped fissures, and overhanging pixel moss/turf ledges.
       */
      cliff(polyOrOpts = {}, maybeOpts = {}) {
        const spec = Array.isArray(polyOrOpts) ? { ...maybeOpts, profile: polyOrOpts } : { ...(polyOrOpts || {}), ...maybeOpts };
        const krnd = rng(((Number(spec.seed ?? seed) * 2246822519) + 31) >>> 0);
        const kn = noise2((Number(spec.seed ?? seed) * 19 + 5) | 0);
        const ramp = (Array.isArray(spec.ramp) && spec.ramp.length >= 2 ? spec.ramp : ['#25293e', '#404a68', '#6b748e', '#a3a5b5']).map(resolveCol);
        while (ramp.length < 4) ramp.push(ramp[ramp.length - 1]);
        const baseY = Math.min(H - 1, Math.round(Number(spec.baseY ?? H - 1)));
        const lx = spec.light === 'right' || (Array.isArray(spec.light) && spec.light[0] > 0) ? 1 : -1;
        let pts = Array.isArray(spec.profile) ? spec.profile.map((p) => [Math.round(Number(p[0])), Math.round(Number(p[1]))]) : [[0, Math.round(H * 0.5)], [W - 1, Math.round(H * 0.5)]];
        pts.sort((a, b) => a[0] - b[0]);
        const x0 = Math.max(0, pts[0][0]), x1 = Math.min(W - 1, pts[pts.length - 1][0]);
        if (x1 <= x0) return api;

        const topY = new Int32Array(x1 - x0 + 1);
        let seg = 0;
        for (let x = x0; x <= x1; x++) {
          while (seg < pts.length - 2 && x > pts[seg + 1][0]) seg++;
          const a = pts[seg], b = pts[Math.min(pts.length - 1, seg + 1)];
          const t = b[0] === a[0] ? 0 : (x - a[0]) / (b[0] - a[0]);
          const jit = Math.round((kn(x * 0.14, 1.7) - 0.5) * 3.2);
          topY[x - x0] = clamp(Math.round(a[1] + (b[1] - a[1]) * t) + jit, 0, baseY);
        }

        // Carve planar vertical-slant rock facets (6-14px wide blocks so clusters stay bold, never noisy)
        const facetEdges = [x0];
        let cur = x0;
        while (cur < x1) {
          cur = Math.min(x1, cur + 6 + Math.floor(krnd() * 9));
          facetEdges.push(cur);
        }
        const turfRamp = spec.turf === false ? null : (Array.isArray(spec.turfRamp) && spec.turfRamp.length >= 2 ? spec.turfRamp : ['#244d46', '#45824a', '#8cc252']).map(resolveCol);

        for (let f = 0; f < facetEdges.length - 1; f++) {
          const fx0 = facetEdges[f], fx1 = facetEdges[f + 1];
          const slope = (topY[fx1 - x0] - topY[fx0 - x0]) / Math.max(1, fx1 - fx0);
          const sunLit = lx < 0 ? slope <= 0.15 : slope >= -0.15;
          const baseIdx = sunLit ? (krnd() > 0.35 ? 2 : 3) : (krnd() > 0.45 ? 1 : 0);
          const slant = lx < 0 ? 0.18 : -0.18;
          for (let x = fx0; x <= fx1; x++) {
            const ty = topY[x - x0];
            for (let y = ty; y <= baseY; y++) {
              const dy = y - ty;
              const seam = Math.abs((x - fx0) - Math.round(dy * slant)) === 0;
              const ledge = ((y + Math.round(x * 0.25)) % 11 === 0) && kn(x * 0.12, y * 0.12) > 0.52;
              let ci = baseIdx;
              if (seam) ci = Math.max(0, baseIdx - 1);
              else if (ledge) ci = sunLit ? Math.min(3, baseIdx + 1) : Math.max(0, baseIdx - 1);
              else if (dy > (baseY - ty) * 0.72) ci = Math.max(0, ci - 1);
              putRaw(ox + x, oy + y, ramp[ci], false);
            }
            // Overhanging pixel grass/moss fringe on gentle top ledges
            if (turfRamp && Math.abs(slope) < 1.15) {
              const hang = 2 + Math.floor(kn(x * 0.25, 9.1) * 4);
              for (let hy = -1; hy <= hang; hy++) {
                const tc = hy <= 0 ? turfRamp[turfRamp.length - 1] : hy < hang ? turfRamp[Math.min(1, turfRamp.length - 1)] : turfRamp[0];
                putRaw(ox + x, oy + ty + hy, tc, false);
              }
              if (ty + hang + 1 <= baseY) putRaw(ox + x, oy + ty + hang + 1, ramp[0], false);
            }
          }
        }
        dirty = true;
        return api;
      },
      /**
       * Clustered pixel-art tree crowns & bushes (`oak`, `pine`, `sakura`, `bush`) with 3-5px leaf medallions (never 1px noise) and optional pixel bark trunk.
       */
      foliage(clustersOrOpts = {}, maybeOpts = {}) {
        const spec = Array.isArray(clustersOrOpts) && Array.isArray(clustersOrOpts[0])
          ? { ...maybeOpts, clusters: clustersOrOpts }
          : Array.isArray(clustersOrOpts) && clustersOrOpts.length >= 2
            ? { ...maybeOpts, at: clustersOrOpts }
            : { ...(clustersOrOpts || {}), ...maybeOpts };
        const frnd = rng(((Number(spec.seed ?? seed) * 1664525) + 43) >>> 0);
        const kind = String(spec.kind ?? 'oak');
        const ramp = (Array.isArray(spec.ramp) && spec.ramp.length >= 2
          ? spec.ramp
          : kind === 'sakura'
            ? ['#6d3c5e', '#ad5d82', '#e89ab5', '#ffe0eb']
            : ['#1d3b3c', '#316647', '#5da14e', '#a9d65b']).map(resolveCol);
        while (ramp.length < 4) ramp.push(ramp[ramp.length - 1]);
        const lx = spec.light === 'right' || (Array.isArray(spec.light) && spec.light[0] > 0) ? 1 : -1;
        const cx0 = Math.round(Number(spec.x ?? (Array.isArray(spec.at) ? spec.at[0] : W * 0.5)));
        const cy0 = Math.round(Number(spec.y ?? (Array.isArray(spec.at) ? spec.at[1] : H * 0.5)));
        const rad = Math.max(5, Math.round(Number(spec.radius ?? spec.r ?? 14)));

        // Optional pixel bark trunk + flared root base
        if (spec.trunk) {
          const barkRamp = (Array.isArray(spec.barkRamp) && spec.barkRamp.length >= 2 ? spec.barkRamp : ['#2e2022', '#593b30', '#875c42']).map(resolveCol);
          const bx = Array.isArray(spec.trunk) ? Math.round(Number(spec.trunk[0])) : cx0;
          const by = Array.isArray(spec.trunk) ? Math.round(Number(spec.trunk[1])) : cy0 + Math.round(rad * 1.45);
          const tw = Math.max(2, Math.round(Number(spec.trunkWidth ?? Math.max(2, rad * 0.24))));
          for (let y = cy0; y <= by; y++) {
            const t = (y - cy0) / Math.max(1, by - cy0);
            const hw = Math.max(1, Math.round((tw * (0.65 + t * 0.55)) * 0.5));
            const curX = Math.round(cx0 + (bx - cx0) * t);
            const rootExtra = t > 0.86 ? Math.round((t - 0.86) * 14) : 0;
            for (let dx = -(hw + rootExtra); dx <= hw + rootExtra; dx++) {
              const underCrown = y < cy0 + Math.round(rad * 0.45);
              const ci = underCrown ? 0 : (dx * lx > 0 ? Math.min(barkRamp.length - 1, 2) : dx * lx < 0 ? 0 : 1);
              putRaw(ox + curX + dx, oy + y, barkRamp[ci], false);
            }
          }
        }

        let lobes = Array.isArray(spec.clusters) ? spec.clusters.map((c) => [Math.round(c[0]), Math.round(c[1]), Math.round(c[2] ?? 6)]) : null;
        if (!lobes) {
          lobes = [];
          if (kind === 'pine') {
            const tiers = Math.max(3, Math.round(rad / 3.5));
            for (let t = 0; t < tiers; t++) {
              const u = t / (tiers - 1);
              const ty = cy0 - rad + Math.round(u * rad * 1.85);
              const span = Math.max(2, Math.round((0.22 + u * 0.85) * rad * 0.78));
              for (let k = -2; k <= 2; k++) {
                lobes.push([cx0 + Math.round((k / 2) * span), ty + Math.abs(k), Math.max(2, Math.round(3 + u * 2.5))]);
              }
            }
          } else {
            lobes.push([cx0, cy0, Math.round(rad * 0.72)]);
            const n = Math.max(5, Math.round(rad * 0.6));
            for (let i = 0; i < n; i++) {
              const a = (i / n) * Math.PI * 2 + (frnd() - 0.5) * 0.45;
              const d = rad * (0.38 + frnd() * 0.42);
              lobes.push([cx0 + Math.round(Math.cos(a) * d), cy0 + Math.round(Math.sin(a) * d * 0.82), Math.max(3, Math.round(rad * (0.34 + frnd() * 0.24)))]);
            }
          }
        }

        // Stamp clustered 3-4px leaf clumps from back/dark to front/lit so clusters read like hand-placed pixel foliage
        for (let pass = 0; pass < 4; pass++) {
          const col = ramp[pass];
          for (const [px, py, pr] of lobes) {
            const offX = pass === 0 ? -lx : pass >= 2 ? lx * Math.max(1, Math.round(pr * 0.22)) : 0;
            const offY = pass === 0 ? Math.max(1, Math.round(pr * 0.25)) : pass === 1 ? 0 : pass === 2 ? -Math.max(1, Math.round(pr * 0.2)) : -Math.max(2, Math.round(pr * 0.42));
            const rUse = pass === 3 ? Math.max(2, Math.round(pr * 0.48)) : pass === 2 ? Math.max(2, Math.round(pr * 0.76)) : pr;
            for (let dy = -rUse; dy <= rUse; dy++) {
              for (let dx = -rUse; dx <= rUse; dx++) {
                if (dx * dx + dy * dy * 1.18 > rUse * rUse) continue;
                if (pass >= 2 && ((px + dx) * 3 + (py + dy) * 5) % 7 === 0) continue; // organic cluster notches, never single-pixel noise
                putRaw(ox + px + offX + dx, oy + py + offY + dy, col, false);
              }
            }
          }
        }
        dirty = true;
        return api;
      },
      /**
       * Integer screen-space pixel-art water reflection & shimmering canal/sea surface (`px.water`).
       * Mirrors lower-layer + current-layer pixels above `horizonY` with scanline wave offsets, tints into `ramp`, and adds pixel shoreline foam & glints.
       */
      water(rectOrY = {}, maybeOpts = {}) {
        const spec = typeof rectOrY === 'number'
          ? { ...maybeOpts, y: rectOrY }
          : Array.isArray(rectOrY) && rectOrY.length >= 4
            ? { ...maybeOpts, x: rectOrY[0], y: rectOrY[1], w: rectOrY[2], h: rectOrY[3] }
            : { ...(rectOrY || {}), ...maybeOpts };
        flush();
        const wrnd = rng(((Number(spec.seed ?? seed) * 3266489917) + 71) >>> 0);
        const wx0 = Math.max(0, Math.round(Number(spec.x ?? 0)));
        const wy0 = Math.max(0, Math.round(Number(spec.y ?? spec.horizonY ?? Math.round(H * 0.65))));
        const ww = Math.min(W - wx0, Math.round(Number(spec.w ?? W - wx0)));
        const wh = Math.min(H - wy0, Math.round(Number(spec.h ?? H - wy0)));
        if (ww <= 0 || wh <= 0) return api;
        const horizonY = Math.round(Number(spec.horizonY ?? wy0));
        const ramp = (Array.isArray(spec.ramp) && spec.ramp.length >= 2 ? spec.ramp : ['#132238', '#1f3b5c', '#33648a', '#7ec4db']).map(resolveCol);
        const foamCol = resolveCol(spec.foamColor ?? '#e6f6ff');
        const glintCol = resolveCol(spec.glintColor ?? '#fff6d6');
        const tintAmt = clamp(Number(spec.tint ?? 0.46), 0.12, 0.88);
        const waveAmp = Number(spec.ripple ?? 2.2);

        // Snapshot composite scene above water (lower layers + current layer) at native pixel resolution
        const snap = canvas(W, H);
        const sx = snap.getContext('2d');
        sx.imageSmoothingEnabled = false;
        if (backdropCanvas) sx.drawImage(backdropCanvas, 0, 0, W, H);
        sx.drawImage(targetCanvas, 0, 0, W, H);
        const src = sx.getImageData(0, 0, W, H).data;

        for (let y = wy0; y < wy0 + wh; y++) {
          const dy = y - wy0;
          const depthT = dy / Math.max(1, wh - 1);
          const shiftX = Math.round(Math.sin(dy * 0.65 + depthT * 5.0) * waveAmp * (0.35 + depthT * 0.9));
          const mirrorY = clamp(horizonY - 1 - Math.round(dy * (0.88 + Math.sin(dy * 0.4) * 0.08)), 0, H - 1);
          const baseWater = ramp[Math.min(ramp.length - 1, Math.floor((1 - depthT) * (ramp.length - 1)))];
          for (let x = wx0; x < wx0 + ww; x++) {
            const sampleX = clamp(x + shiftX, 0, W - 1);
            const si = (mirrorY * W + sampleX) * 4;
            let r = baseWater[0], g = baseWater[1], b = baseWater[2];
            if (src[si + 3] > 20) {
              const lum = (0.2126 * src[si] + 0.7152 * src[si + 1] + 0.0722 * src[si + 2]) / 255;
              // Warm lanterns/windows stay luminous in reflection while sky/cliffs blend softly into deep water ramp
              const keep = lum > 0.72 ? clamp(0.76 - depthT * 0.25, 0.35, 0.82) : clamp((1 - tintAmt) * (1 - depthT * 0.38), 0.15, 0.72);
              r = Math.round(src[si] * keep + baseWater[0] * (1 - keep));
              g = Math.round(src[si + 1] * keep + baseWater[1] * (1 - keep));
              b = Math.round(src[si + 2] * keep + baseWater[2] * (1 - keep));
              if (lockPalette && palRgba && palRgba.length) {
                const q = pxNearestColor(r, g, b, palRgba);
                r = q[0]; g = q[1]; b = q[2];
              }
            }
            putRaw(ox + x, oy + y, [r, g, b, 255], false);
          }
        }

        // Shoreline broken pixel foam along wy0..wy0+1
        if (spec.foam !== false) {
          for (let x = wx0; x < wx0 + ww; x++) {
            const n = Math.sin(x * 0.37) + Math.cos(x * 0.13);
            if (n > -0.35) putRaw(ox + x, oy + wy0, foamCol, false);
            if (n > 0.65 && wy0 + 1 < wy0 + wh) putRaw(ox + x, oy + wy0 + 1, ramp[ramp.length - 1], false);
          }
        }

        // Crisp horizontal 2-5px water shimmer glints
        if (spec.shimmer !== false) {
          const glints = Math.round((ww * wh) / 210);
          for (let g = 0; g < glints; g++) {
            const vt = Math.pow(wrnd(), 1.15);
            const gy = wy0 + 2 + Math.floor(vt * Math.max(1, wh - 3));
            const gx = wx0 + Math.floor(wrnd() * Math.max(1, ww - 5));
            const glen = Math.max(1, Math.round((1.5 + (1 - vt) * 3.5)));
            const gc = vt < 0.35 ? glintCol : ramp[ramp.length - 1];
            for (let k = 0; k < glen && gx + k < wx0 + ww; k++) putRaw(ox + gx + k, oy + gy, gc, false);
          }
        }
        dirty = true;
        return api;
      },
      /**
       * Crisp binary-thresholded integer pixel typography (supports CJK & Latin, horizontal & vertical `dir: 'v'`,
       * integer `scale`, 1px `shadow` and `outline` with zero anti-aliased grey fringe).
       */
      text(x, y, str, opts = {}) {
        const raw = String(str ?? '');
        if (!raw.length) return { width: 0, height: 0 };
        const size = clamp(Math.round(Number(opts.size) || 12), 6, 48);
        const mul = clamp(Math.round(Number(opts.scale) || 1), 1, 8);
        const thresh = clamp(Math.round(Number(opts.threshold) || 112), 32, 220);
        const dir = opts.dir === 'v' ? 'v' : 'h';
        const align = opts.align || 'left';
        const tracking = Math.round(Number(opts.tracking) || (dir === 'v' ? 1 : 0));
        const lineGap = Math.round(Number(opts.lineGap) || 2);
        const col = resolveCol(opts.color ?? '#f4efe6');
        const outCol = opts.outline ? resolveCol(opts.outline) : null;
        const shCol = opts.shadow ? resolveCol(opts.shadow) : null;
        const shOff = Array.isArray(opts.shadowOffset) ? opts.shadowOffset : [1, 1];
        const fam = opts.font || '"NSimSun", "SimSun", "PMingLiU", "MS Gothic", "Consolas", monospace';
        const weight = opts.bold ? '700 ' : '';

        // Rasterize glyph string onto tiny offscreen scratch canvas, then threshold alpha onto integer grid
        const lines = raw.split('\n');
        const measureC = canvas(8, 8);
        const mx = measureC.getContext('2d');
        mx.font = `${weight}${size}px ${fam}`;

        const masks = [];
        let blockW = 0, blockH = 0;
        if (dir === 'h') {
          for (const ln of lines) {
            const chars = [...ln];
            let cw = 0;
            const cws = chars.map((ch) => {
              const w = Math.max(1, Math.ceil(mx.measureText(ch).width));
              cw += w;
              return w;
            });
            cw += Math.max(0, chars.length - 1) * tracking;
            const pad = 3;
            const rc = canvas(Math.max(4, cw + pad * 2), size + pad * 2);
            const rx = rc.getContext('2d');
            rx.imageSmoothingEnabled = false;
            rx.font = `${weight}${size}px ${fam}`;
            rx.textBaseline = 'top';
            rx.fillStyle = '#ffffff';
            let cxp = pad;
            for (let i = 0; i < chars.length; i++) {
              rx.fillText(chars[i], cxp, pad);
              cxp += cws[i] + tracking;
            }
            const id = rx.getImageData(0, 0, rc.width, rc.height).data;
            let x0 = rc.width, y0 = rc.height, x1 = -1, y1 = -1;
            const hit = new Uint8Array(rc.width * rc.height);
            for (let py = 0; py < rc.height; py++) {
              for (let px = 0; px < rc.width; px++) {
                if (id[(py * rc.width + px) * 4 + 3] >= thresh) {
                  hit[py * rc.width + px] = 1;
                  if (px < x0) x0 = px;
                  if (py < y0) y0 = py;
                  if (px > x1) x1 = px;
                  if (py > y1) y1 = py;
                }
              }
            }
            const lw = x1 >= x0 ? x1 - x0 + 1 : 0;
            const lh = y1 >= y0 ? y1 - y0 + 1 : size;
            masks.push({ hit, rw: rc.width, x0: x1 >= x0 ? x0 : 0, y0: pad, w: lw, h: size });
            blockW = Math.max(blockW, lw);
          }
          blockH = lines.length * size + Math.max(0, lines.length - 1) * lineGap;
        } else {
          // Vertical columns (right-to-left traditional CJK column order)
          for (const colStr of lines) {
            const chars = [...colStr];
            const pad = 3;
            const cellH = size + Math.max(0, tracking);
            const rc = canvas(size + pad * 2, Math.max(4, chars.length * cellH + pad * 2));
            const rx = rc.getContext('2d');
            rx.imageSmoothingEnabled = false;
            rx.font = `${weight}${size}px ${fam}`;
            rx.textBaseline = 'top';
            rx.textAlign = 'center';
            rx.fillStyle = '#ffffff';
            for (let i = 0; i < chars.length; i++) {
              rx.fillText(chars[i], Math.floor(rc.width / 2), pad + i * cellH);
            }
            const id = rx.getImageData(0, 0, rc.width, rc.height).data;
            const hit = new Uint8Array(rc.width * rc.height);
            for (let i = 0; i < hit.length; i++) if (id[i * 4 + 3] >= thresh) hit[i] = 1;
            const chH = Math.max(1, chars.length * cellH - Math.max(0, tracking));
            masks.push({ hit, rw: rc.width, x0: pad, y0: pad, w: size, h: chH });
            blockH = Math.max(blockH, chH);
          }
          blockW = lines.length * size + Math.max(0, lines.length - 1) * lineGap;
        }

        const totalW = blockW * mul;
        const totalH = blockH * mul;
        let baseX = Math.round(x);
        if (align === 'center') baseX -= Math.floor(totalW / 2);
        else if (align === 'right') baseX -= totalW;
        const baseY = Math.round(y);

        const stampDot = (gx, gy, rgba) => {
          for (let sy = 0; sy < mul; sy++) {
            for (let sx = 0; sx < mul; sx++) putRaw(ox + gx + sx, oy + gy + sy, rgba, false);
          }
        };

        // Collect glyph foreground cells in unscaled block coordinates
        const fg = [];
        const fgSet = new Set();
        for (let li = 0; li < masks.length; li++) {
          const m = masks[li];
          let lxOff = 0, lyOff = 0;
          if (dir === 'h') {
            if (align === 'center') lxOff = Math.floor((blockW - m.w) / 2);
            else if (align === 'right') lxOff = blockW - m.w;
            lyOff = li * (size + lineGap);
          } else {
            lxOff = (masks.length - 1 - li) * (size + lineGap);
          }
          for (let py = 0; py < m.h + 3; py++) {
            const sy = m.y0 + py;
            if (sy < 0 || sy * m.rw >= m.hit.length) continue;
            for (let px = 0; px < m.w + 3; px++) {
              const sx = m.x0 + px;
              if (sx < 0 || sx >= m.rw) continue;
              if (m.hit[sy * m.rw + sx]) {
                const bx = lxOff + px, by = lyOff + py;
                fg.push([bx, by]);
                fgSet.add((by << 16) | (bx & 0xffff));
              }
            }
          }
        }

        if (shCol) {
          const sdx = Math.round(Number(shOff[0]) || 0) * mul;
          const sdy = Math.round(Number(shOff[1]) || 0) * mul;
          for (const [bx, by] of fg) stampDot(baseX + bx * mul + sdx, baseY + by * mul + sdy, shCol);
        }
        if (outCol) {
          const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
          for (const [bx, by] of fg) {
            for (const [dx, dy] of dirs) {
              const nx = bx + dx, ny = by + dy;
              if (!fgSet.has((ny << 16) | (nx & 0xffff))) stampDot(baseX + nx * mul, baseY + ny * mul, outCol);
            }
          }
        }
        for (const [bx, by] of fg) stampDot(baseX + bx * mul, baseY + by * mul, col);
        dirty = true;
        return { width: totalW, height: totalH };
      },
    };
    return api;
  }

  function pxScaleCanvas(src, factor) {
    const k = Math.max(1, Math.min(16, Math.round(Number(factor) || 1)));
    if (k <= 1) return src;
    const out = canvas(src.width * k, src.height * k);
    const ox = out.getContext('2d');
    ox.imageSmoothingEnabled = false;
    ox.drawImage(src, 0, 0, out.width, out.height);
    return out;
  }

  function pxStats(c) {
    const W = c.width, H = c.height;
    const d = c.getContext('2d').getImageData(0, 0, W, H).data;
    const colors = new Set();
    let clear = 0;
    const n = W * H;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 16) clear++;
      else colors.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    }
    return { width: W, height: H, uniqueColors: colors.size, transparentPct: Math.round((clear / Math.max(1, n)) * 100) };
  }
