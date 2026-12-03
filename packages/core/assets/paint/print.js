// Favilla paint engine — non-template physical printmaking, surface chemistry & UI photo-harmonization operators.
  // Turns arbitrary custom geometry, mathematical fields, or external diffusion renders into cohesive frontend-ready media.

  /**
   * Seamless physical paper, cloth, mineral, or board surface field (`s.stock`).
   * Uses periodic wrap noise when `tile !== false` so small `256×256`–`384×384` CSS tiles repeat with zero seam.
   */
  function applyStock(c, opts = {}, seed = 1, tileDefault = false) {
    const W = c.width, H = c.height;
    if (W < 4 || H < 4) return;
    const tile = opts.tile !== undefined ? Boolean(opts.tile) : Boolean(tileDefault);
    const transparent = opts.base === 'transparent' || opts.base === 'none';
    const base = transparent ? [128, 128, 128] : parseColor(opts.base ?? opts.color ?? '#f2eee6');
    const tooth = clamp(Number(opts.tooth ?? 0.022), 0, 0.06);
    const fiber = clamp(Number(opts.fiber ?? 0.018), 0, 0.06);
    const weave = clamp(Number(opts.weave ?? 0), 0, 0.06);
    const fleck = clamp(Number(opts.fleck ?? 0.0012), 0, 0.02);
    const pitch = Math.max(3, Math.round(Number(opts.pitch ?? 8)));
    const fleckRgb = opts.fleckColor ? parseColor(opts.fleckColor) : [base[0] * 0.72, base[1] * 0.68, base[2] * 0.62];
    const n1 = noise2(seed * 37 + 11);
    const n2 = noise2(seed * 73 + 29);
    const r = rng(seed * 131 + 7);
    const cx = c.getContext('2d');
    const img = cx.getImageData(0, 0, W, H);
    const d = img.data;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const broad = fbm(n1, x, y, Math.max(24, Math.round(Math.min(W, H) * 0.25)), 3, W, H, tile) - 0.5;
        const micro = fbm(n2, x, y, 4, 2, W, H, tile) - 0.5;
        // Wrap-safe anisotropic cellulose/linen fiber modulation using integer harmonic periods
        const fx = fbm(n1, x, y * 0.25, 12, 2, W, Math.max(4, Math.round(H * 0.25)), tile) - 0.5;
        const fy = fbm(n2, x * 0.25, y, Math.max(4, Math.round(W * 0.25)), 12, 2, tile) - 0.5;
        let delta = (broad * 0.55 + micro * 0.85) * tooth * 255 + (fx * 0.7 + fy * 0.3) * fiber * 255;
        if (weave > 0) {
          const wx = Math.sin((x / pitch) * Math.PI * 2);
          const wy = Math.sin((y / pitch) * Math.PI * 2);
          delta += (wx * wy) * weave * 255;
        }
        if (transparent) {
          const a = clamp(Math.round(Math.abs(delta) * 5.5), 0, 56);
          const ink = delta >= 0 ? 255 : 0;
          d[i] = ink; d[i + 1] = ink; d[i + 2] = ink; d[i + 3] = Math.max(d[i + 3], a);
        } else {
          d[i] = clamp(base[0] + delta, 0, 255);
          d[i + 1] = clamp(base[1] + delta * 0.98, 0, 255);
          d[i + 2] = clamp(base[2] + delta * 0.94, 0, 255);
          d[i + 3] = 255;
        }
      }
    }
    const flecks = Math.round(W * H * fleck);
    for (let k = 0; k < flecks; k++) {
      const fx = Math.floor(r() * W), fy = Math.floor(r() * H);
      const len = 1 + Math.floor(r() * 2);
      const dx = r() > 0.5 ? 1 : 0, dy = 1 - dx;
      const mix = 0.25 + r() * 0.35;
      for (let s = 0; s < len; s++) {
        const px = tile ? (fx + dx * s) % W : clamp(fx + dx * s, 0, W - 1);
        const py = tile ? (fy + dy * s) % H : clamp(fy + dy * s, 0, H - 1);
        const idx = (py * W + px) * 4;
        if (transparent) {
          d[idx] = fleckRgb[0]; d[idx + 1] = fleckRgb[1]; d[idx + 2] = fleckRgb[2];
          d[idx + 3] = Math.max(d[idx + 3], Math.round(mix * 110));
        } else {
          d[idx] = clamp(d[idx] + (fleckRgb[0] - d[idx]) * mix, 0, 255);
          d[idx + 1] = clamp(d[idx + 1] + (fleckRgb[1] - d[idx + 1]) * mix, 0, 255);
          d[idx + 2] = clamp(d[idx + 2] + (fleckRgb[2] - d[idx + 2]) * mix, 0, 255);
        }
      }
    }
    cx.putImageData(img, 0, 0);
  }

  /**
   * Value-driven copperplate / woodcut swell-line engraving (`s.engrave`).
   * Converts the current layer's luminance + alpha field into variable-width engraved lines locked to `ink` & `paper`.
   */
  function applyEngrave(c, opts = {}, seed = 1) {
    const W = c.width, H = c.height;
    if (W < 4 || H < 4) return;
    const cx = c.getContext('2d');
    const src = cx.getImageData(0, 0, W, H).data;
    const ink = parseColor(opts.ink ?? opts.color ?? '#181715');
    const transparent = !opts.paper || opts.paper === 'transparent' || opts.paper === 'none';
    const paper = transparent ? [0, 0, 0] : parseColor(opts.paper);
    const pitch = clamp(Number(opts.pitch ?? opts.spacing ?? 5.5), 2.5, 24);
    const angle = ((Number(opts.angle ?? 26) * Math.PI) / 180);
    const cosA = Math.cos(angle), sinA = Math.sin(angle);
    const curl = Number(opts.curl ?? 0.16) * pitch;
    const cross = clamp(Number(opts.cross ?? 0.35), 0, 1);
    const invert = Boolean(opts.invert);
    const minDuty = clamp(Number(opts.minDuty ?? 0.04), 0, 0.45);
    const maxDuty = clamp(Number(opts.maxDuty ?? 0.86), 0.2, 0.98);
    const n = noise2(seed * 59 + 17);
    const out = cx.createImageData(W, H);
    const od = out.data;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const a = src[i + 3] / 255;
        if (a <= 0.03) {
          if (!transparent) { od[i] = paper[0]; od[i + 1] = paper[1]; od[i + 2] = paper[2]; od[i + 3] = 255; }
          continue;
        }
        const lum = (0.2126 * src[i] + 0.7152 * src[i + 1] + 0.0722 * src[i + 2]) / 255;
        const tone = clamp((invert ? lum : 1 - lum) * a);
        const warp = curl ? (n(x * 0.018, y * 0.018) - 0.5) * 2 * curl : 0;
        const v1 = (-x * sinA + y * cosA + warp) / pitch;
        const dist1 = Math.abs(v1 - Math.round(v1)) * 2; // [0..1], 0 at line center
        const duty1 = tone <= 0.03 ? 0 : minDuty + (maxDuty - minDuty) * Math.pow(tone, 0.88);
        const aa = 1.35 / pitch;
        let coverage = duty1 > 0 ? 1 - smooth(Math.max(0, duty1 - aa), duty1 + aa, dist1) : 0;
        if (cross > 0 && tone > 0.52) {
          const u2 = (x * cosA + y * sinA - warp * 0.6) / (pitch * 1.15);
          const dist2 = Math.abs(u2 - Math.round(u2)) * 2;
          const duty2 = ((tone - 0.52) / 0.48) * cross * 0.68;
          const cov2 = 1 - smooth(Math.max(0, duty2 - aa), duty2 + aa, dist2);
          coverage = Math.max(coverage, cov2);
        }
        if (transparent) {
          od[i] = ink[0]; od[i + 1] = ink[1]; od[i + 2] = ink[2];
          od[i + 3] = Math.round(clamp(coverage * a) * 255);
        } else {
          const k = clamp(coverage * a);
          od[i] = Math.round(paper[0] + (ink[0] - paper[0]) * k);
          od[i + 1] = Math.round(paper[1] + (ink[1] - paper[1]) * k);
          od[i + 2] = Math.round(paper[2] + (ink[2] - paper[2]) * k);
          od[i + 3] = 255;
        }
      }
    }
    cx.putImageData(out, 0, 0);
  }

  /**
   * Risograph / editorial print screen (`s.halftone`).
   * Screens the current layer's value field into anti-aliased AM dots or lines in `ink` (plus optional 2nd `accent` drum).
   */
  function applyHalftone(c, opts = {}) {
    const W = c.width, H = c.height;
    if (W < 4 || H < 4) return;
    const cx = c.getContext('2d');
    const src = cx.getImageData(0, 0, W, H).data;
    const ink = parseColor(opts.ink ?? opts.color ?? '#181715');
    const accent = opts.accent ? parseColor(opts.accent) : null;
    const shift = Array.isArray(opts.shift) ? [Number(opts.shift[0] ?? 1.5), Number(opts.shift[1] ?? 1.2)] : [1.5, 1.2];
    const transparent = !opts.paper || opts.paper === 'transparent' || opts.paper === 'none';
    const paper = transparent ? [0, 0, 0] : parseColor(opts.paper);
    const pitch = clamp(Number(opts.pitch ?? 6), 3, 28);
    const angle = ((Number(opts.angle ?? 22.5) * Math.PI) / 180);
    const cosA = Math.cos(angle), sinA = Math.sin(angle);
    const shape = opts.shape === 'line' ? 'line' : 'dot';
    const invert = Boolean(opts.invert);
    const out = cx.createImageData(W, H);
    const od = out.data;

    const sampleTone = (px, py) => {
      const ix = clamp(Math.round(px), 0, W - 1), iy = clamp(Math.round(py), 0, H - 1);
      const k = (iy * W + ix) * 4;
      const a = src[k + 3] / 255;
      if (a <= 0.03) return { tone: 0, chroma: 0, a: 0 };
      const r = src[k], g = src[k + 1], b = src[k + 2];
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
      return { tone: clamp((invert ? lum : 1 - lum) * a), chroma: maxC > 8 ? (maxC - minC) / maxC : 0, a };
    };

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const s0 = sampleTone(x, y);
        if (s0.a <= 0.03) {
          if (!transparent) { od[i] = paper[0]; od[i + 1] = paper[1]; od[i + 2] = paper[2]; od[i + 3] = 255; }
          continue;
        }
        const u = (x * cosA + y * sinA) / pitch;
        const v = (-x * sinA + y * cosA) / pitch;
        const du = u - Math.round(u), dv = v - Math.round(v);
        const dist = shape === 'line' ? Math.abs(dv) * 2 : Math.hypot(du, dv) * 1.4142;
        const rad = Math.sqrt(clamp(s0.tone)) * 0.96;
        const aa = 1.4 / pitch;
        const cov1 = s0.tone <= 0.02 ? 0 : 1 - smooth(Math.max(0, rad - aa), rad + aa, dist);
        let cov2 = 0;
        if (accent) {
          const s2 = sampleTone(x - shift[0], y - shift[1]);
          const u2 = ((x - shift[0]) * cosA - (y - shift[1]) * sinA) / pitch;
          const v2 = ((x - shift[0]) * sinA + (y - shift[1]) * cosA) / pitch;
          const dist2 = Math.hypot(u2 - Math.round(u2), v2 - Math.round(v2)) * 1.4142;
          const rad2 = Math.sqrt(clamp(s2.chroma * 0.85)) * 0.88;
          cov2 = s2.chroma <= 0.08 ? 0 : 1 - smooth(Math.max(0, rad2 - aa), rad2 + aa, dist2);
        }
        if (transparent) {
          const tot = clamp(cov1 + cov2 * (1 - cov1 * 0.65));
          const wAcc = tot > 1e-4 ? clamp((cov2 * (1 - cov1 * 0.5)) / tot) : 0;
          od[i] = Math.round(ink[0] + ((accent ? accent[0] : ink[0]) - ink[0]) * wAcc);
          od[i + 1] = Math.round(ink[1] + ((accent ? accent[1] : ink[1]) - ink[1]) * wAcc);
          od[i + 2] = Math.round(ink[2] + ((accent ? accent[2] : ink[2]) - ink[2]) * wAcc);
          od[i + 3] = Math.round(tot * s0.a * 255);
        } else {
          let r = paper[0], g = paper[1], b = paper[2];
          r += (ink[0] - r) * cov1; g += (ink[1] - g) * cov1; b += (ink[2] - b) * cov1;
          if (accent && cov2 > 0) {
            const k2 = cov2 * 0.78;
            r += (accent[0] - r) * k2; g += (accent[1] - g) * k2; b += (accent[2] - b) * k2;
          }
          od[i] = clamp(r, 0, 255); od[i + 1] = clamp(g, 0, 255); od[i + 2] = clamp(b, 0, 255); od[i + 3] = 255;
        }
      }
    }
    cx.putImageData(out, 0, 0);
  }

  /**
   * Physical letterpress / woodblock ink transfer (`s.inkpress`).
   * Gives arbitrary vector/geometric shapes drawn on the current layer organic capillary edge-bite and subtle paper-tooth dry pores.
   */
  function applyInkpress(c, opts = {}, seed = 1) {
    const W = c.width, H = c.height;
    if (W < 4 || H < 4) return;
    const bleed = clamp(Number(opts.bleed ?? 1.25), 0, 4);
    const dry = clamp(Number(opts.dry ?? 0.14), 0, 0.55);
    const rim = clamp(Number(opts.edgePool ?? 0.18), 0, 0.5);
    const cx = c.getContext('2d');
    const src = cx.getImageData(0, 0, W, H);
    const sd = src.data;
    const out = cx.createImageData(W, H);
    const od = out.data;
    const nEdge = noise2(seed * 89 + 5);
    const nDry = noise2(seed * 149 + 31);

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const dx = (nEdge(x * 0.24, y * 0.24) - 0.5) * 2 * bleed;
        const dy = (nEdge(x * 0.24 + 37.2, y * 0.24 - 19.4) - 0.5) * 2 * bleed;
        const sx = clamp(Math.round(x + dx), 0, W - 1);
        const sy = clamp(Math.round(y + dy), 0, H - 1);
        const si = (sy * W + sx) * 4;
        const i = (y * W + x) * 4;
        let a = sd[si + 3] / 255;
        if (a <= 0.02) continue;
        const nL = sd[(sy * W + clamp(sx - 2, 0, W - 1)) * 4 + 3] / 255;
        const nR = sd[(sy * W + clamp(sx + 2, 0, W - 1)) * 4 + 3] / 255;
        const nU = sd[(clamp(sy - 2, 0, H - 1) * W + sx) * 4 + 3] / 255;
        const nD = sd[(clamp(sy + 2, 0, H - 1) * W + sx) * 4 + 3] / 255;
        const interior = Math.min(nL, nR, nU, nD);
        const pore = nDry(x * 0.42, y * 0.42) * 0.65 + nDry(x * 0.11, y * 0.11) * 0.35;
        if (dry > 0 && interior > 0.7 && pore < dry * 0.72) {
          a *= smooth(dry * 0.35, dry * 0.72, pore);
        }
        const edgeRing = rim * clamp(a - interior, 0, 1);
        od[i] = clamp(sd[si] * (1 - edgeRing * 0.35), 0, 255);
        od[i + 1] = clamp(sd[si + 1] * (1 - edgeRing * 0.35), 0, 255);
        od[i + 2] = clamp(sd[si + 2] * (1 - edgeRing * 0.35), 0, 255);
        od[i + 3] = Math.round(clamp(a) * 255);
      }
    }
    cx.putImageData(out, 0, 0);
  }

  /**
   * Photo-to-UI palette & edge harmonizer (`s.gradeForUi`).
   * Locks raw generated/photographic images to the webpage's exact `--ground`, `--ink`, and `--accent` tokens,
   * eliminating cold out-of-gamut shadow boxes and optionally dissolving specified borders cleanly into `--ground`.
   */
  function applyGradeForUi(c, opts = {}, seed = 1) {
    const W = c.width, H = c.height;
    if (W < 4 || H < 4) return;
    const ground = parseColor(opts.ground ?? '#18191b');
    const gLum = (0.2126 * ground[0] + 0.7152 * ground[1] + 0.0722 * ground[2]) / 255;
    const isDarkGround = gLum < 0.5;
    const accent = opts.accent ? parseColor(opts.accent) : null;
    const groundLock = clamp(Number(opts.groundLock ?? 0.82), 0, 1);
    const desat = clamp(Number(opts.desat ?? 0.22), 0, 0.9);
    const accentPull = clamp(Number(opts.accentPull ?? (accent ? 0.16 : 0)), 0, 0.6);
    const grain = clamp(Number(opts.grain ?? 0.018), 0, 0.06);
    const fadeCfg = opts.edgeFade && typeof opts.edgeFade === 'object' ? opts.edgeFade : opts.edgeFade ? { sides: 'all', width: Number(opts.edgeFade) || 0.16 } : null;
    const fadeW = fadeCfg ? clamp(Number(fadeCfg.width ?? 0.16), 0.02, 0.48) : 0;
    const sides = String(fadeCfg?.sides ?? 'all');
    const toAlpha = Boolean(fadeCfg?.transparent);
    const n = noise2(seed * 107 + 23);
    const cx = c.getContext('2d');
    const img = cx.getImageData(0, 0, W, H);
    const d = img.data;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (d[i + 3] < 4) continue;
        let r = d[i], g = d[i + 1], b = d[i + 2];
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        if (desat > 0) {
          const m = lum * 255;
          r += (m - r) * desat; g += (m - g) * desat; b += (m - b) * desat;
        }
        // Anchor deep shadow toe (dark UI) or bright paper shoulder (light UI) smoothly into the page's exact ground RGB
        if (groundLock > 0) {
          const w = isDarkGround ? (1 - smooth(0.02, 0.34, lum)) * groundLock * 0.88 : smooth(0.68, 0.98, lum) * groundLock * 0.85;
          r += (ground[0] - r) * w; g += (ground[1] - g) * w; b += (ground[2] - b) * w;
        }
        if (accent && accentPull > 0) {
          const midHi = smooth(0.32, 0.78, lum) * (1 - smooth(0.86, 0.99, lum)) * accentPull;
          r += (accent[0] - r) * midHi; g += (accent[1] - g) * midHi; b += (accent[2] - b) * midHi;
        }
        if (grain > 0) {
          const gv = (n(x * 0.75, y * 0.75) - 0.5) * grain * 255;
          r += gv; g += gv; b += gv;
        }
        let fade = 0;
        if (fadeW > 0) {
          const u = x / Math.max(1, W - 1), v = y / Math.max(1, H - 1);
          const jitter = (n(x * 0.03, y * 0.03) - 0.5) * fadeW * 0.32;
          const checkSide = (dist) => 1 - smooth(0, fadeW, clamp(dist + jitter, 0, 1));
          if (sides === 'all' || sides.includes('left')) fade = Math.max(fade, checkSide(u));
          if (sides === 'all' || sides.includes('right')) fade = Math.max(fade, checkSide(1 - u));
          if (sides === 'all' || sides.includes('top')) fade = Math.max(fade, checkSide(v));
          if (sides === 'all' || sides.includes('bottom')) fade = Math.max(fade, checkSide(1 - v));
        }
        if (fade > 0) {
          if (toAlpha) d[i + 3] = Math.round(d[i + 3] * (1 - fade));
          else { r += (ground[0] - r) * fade; g += (ground[1] - g) * fade; b += (ground[2] - b) * fade; }
        }
        d[i] = clamp(r, 0, 255); d[i + 1] = clamp(g, 0, 255); d[i + 2] = clamp(b, 0, 255);
      }
    }
    cx.putImageData(img, 0, 0);
  }

  /**
   * 6. Visual salience centroid (`s.focalPoint`):
   *    Measures contrast, chroma, and alpha mass against the outer border ground so responsive CSS
   *    (`object-fit: cover; object-position: X% Y%`) keeps the focal subject framed on narrow/mobile viewports.
   */
  function computeFocalPoint(canvas, opts = {}) {
    const cx = canvas?.getContext?.('2d', { willReadFrequently: true });
    if (!cx) return { x: 0, y: 0, fx: 50, fy: 50, objectPosition: '50% 50%' };
    const W = canvas.width, H = canvas.height;
    if (W < 4 || H < 4) return { x: Math.round(W / 2), y: Math.round(H / 2), fx: 50, fy: 50, objectPosition: '50% 50%' };
    const d = cx.getImageData(0, 0, W, H).data;

    let bg = opts.ground ? parseColor(opts.ground) : null;
    if (!bg) {
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      const sample = (x, y) => {
        const i = (y * W + x) * 4;
        if (d[i + 3] < 16) return;
        sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; cnt++;
      };
      for (let x = 0; x < W; x += 2) { sample(x, 0); sample(x, H - 1); }
      for (let y = 1; y < H - 1; y += 2) { sample(0, y); sample(W - 1, y); }
      bg = cnt > 0 ? [sr / cnt, sg / cnt, sb / cnt] : [128, 128, 128];
    }

    let wx = 0, wy = 0, wsum = 0;
    const step = Math.max(1, Math.floor(Math.min(W, H) / 160));
    for (let y = step; y < H - step; y += step) {
      const vy = Math.min(y / H, (H - 1 - y) / H);
      const borderTaperY = smooth(0, 0.04, vy);
      for (let x = step; x < W - step; x += step) {
        const i = (y * W + x) * 4;
        const a = d[i + 3] / 255;
        if (a < 0.05) continue;
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const dr = r - bg[0], dg = g - bg[1], db = b - bg[2];
        const bgDist = Math.sqrt(dr * dr + dg * dg + db * db) / 441.67;
        const ir = (y * W + (x + step)) * 4, idn = ((y + step) * W + x) * 4;
        const gx = Math.abs(r - d[ir]) + Math.abs(g - d[ir + 1]) + Math.abs(b - d[ir + 2]);
        const gy = Math.abs(r - d[idn]) + Math.abs(g - d[idn + 1]) + Math.abs(b - d[idn + 2]);
        const edge = (gx + gy) / 1530;
        const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
        const vx = Math.min(x / W, (W - 1 - x) / W);
        const w = a * borderTaperY * smooth(0, 0.04, vx) * (bgDist * 0.58 + edge * 0.28 + chroma * 0.14);
        if (w > 0.035) {
          const w2 = w * w;
          wx += x * w2; wy += y * w2; wsum += w2;
        }
      }
    }

    const px = wsum > 1e-5 ? Math.round(wx / wsum) : Math.round(W / 2);
    const py = wsum > 1e-5 ? Math.round(wy / wsum) : Math.round(H / 2);
    const fx = clamp(Math.round((px / Math.max(1, W - 1)) * 100), 6, 94);
    const fy = clamp(Math.round((py / Math.max(1, H - 1)) * 100), 6, 94);
    return { x: px, y: py, fx, fy, objectPosition: `${fx}% ${fy}%` };
  }

