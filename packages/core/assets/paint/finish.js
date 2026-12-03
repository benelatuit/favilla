// Favilla paint engine — finishing passes (Kuwahara painterly unifier, tonal adjustments, bloom, chromatic dispersion, cel lighting).
  // ---------- adjustments ----------

  /**
   * Fast O(1) Summed-Area-Table 4-quadrant Kuwahara painterly brush unifier (`美術ボード塗り統合`).
   * Coalesces flat digital gradients and vector facets into tactile 2D gouache brush planes while keeping silhouettes,
   * mullions, eyes, and cel boundaries 100% crisp via minimum-variance quadrant selection.
   */
  function applyPainterly(c, rawOpts = {}, seed = 1) {
    if (!rawOpts) return;
    const opts = typeof rawOpts === 'number' ? { strength: rawOpts } : rawOpts === true ? {} : rawOpts;
    const strength = clamp(Number(opts.strength ?? 0.62), 0, 1);
    if (strength <= 0.01) return;
    const W = c.width, H = c.height;
    if (W < 8 || H < 8) return;
    const baseR = clamp(Math.round(Number(opts.radius ?? 2)), 1, 6);
    const rawTooth = Number(opts.tooth ?? 0.018);
    // Normalize coarse `0.10–0.25` inputs into subtle cold-press watercolor paper fiber (`<= 0.026`) without sandpaper speckle
    const toothAmt = rawTooth <= 0 ? 0 : rawTooth <= 0.04 ? rawTooth : Math.min(0.026, 0.011 + rawTooth * 0.06);
    const cx = c.getContext('2d');
    const img = cx.getImageData(0, 0, W, H);
    const sd = img.data;
    const out = cx.createImageData(W, H);
    const od = out.data;
    const stride = W + 1;
    const total = stride * (H + 1);
    const sR = new Float64Array(total);
    const sG = new Float64Array(total);
    const sB = new Float64Array(total);
    const sL = new Float64Array(total);
    const sL2 = new Float64Array(total);

    for (let y = 0; y < H; y++) {
      let rRow = 0, gRow = 0, bRow = 0, lRow = 0, l2Row = 0;
      const rowOff = (y + 1) * stride;
      const prevOff = y * stride;
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const r = sd[i], g = sd[i + 1], b = sd[i + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        rRow += r; gRow += g; bRow += b; lRow += lum; l2Row += lum * lum;
        const k = rowOff + x + 1;
        const pk = prevOff + x + 1;
        sR[k] = sR[pk] + rRow;
        sG[k] = sG[pk] + gRow;
        sB[k] = sB[pk] + bRow;
        sL[k] = sL[pk] + lRow;
        sL2[k] = sL2[pk] + l2Row;
      }
    }

    const nTooth = toothAmt > 0 ? noise2(seed * 41 + 19) : null;
    // Fine-detail protection (`精细线条保护`): preserves crisp 1–3px eyes, eyelashes, mullions, ironwork, and thin rim highlights
    // while giving broad walls, roofs, skies, and hills full painterly Kuwahara unification.
    const detailProtect = clamp(Number(opts.detailProtect ?? 0.78), 0, 1);
    const pigment = clamp(Number(opts.pigment ?? 0.38), 0, 1);
    const nWash = pigment > 0.01 ? noise2(seed * 211 + 53) : null;
    const lumAt = (px, py) => {
      const k = (clamp(py, 0, H - 1) * W + clamp(px, 0, W - 1)) * 4;
      return 0.299 * sd[k] + 0.587 * sd[k + 1] + 0.114 * sd[k + 2];
    };
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (sd[i + 3] < 8) {
          od[i] = sd[i]; od[i + 1] = sd[i + 1]; od[i + 2] = sd[i + 2]; od[i + 3] = sd[i + 3];
          continue;
        }
        const r = baseR;
        const x0 = Math.max(0, x - r), x1 = x, x2 = Math.min(W - 1, x + r);
        const y0 = Math.max(0, y - r), y1 = y, y2 = Math.min(H - 1, y + r);
        let bestVar = Infinity, bestR = sd[i], bestG = sd[i + 1], bestB = sd[i + 2];

        // 4 overlapping quadrants: NW, NE, SW, SE
        for (let q = 0; q < 4; q++) {
          const ax = q & 1 ? x1 : x0;
          const bx = (q & 1 ? x2 : x1) + 1;
          const ay = q & 2 ? y1 : y0;
          const by = (q & 2 ? y2 : y1) + 1;
          const cnt = (bx - ax) * (by - ay);
          if (cnt <= 0) continue;
          const k00 = ay * stride + ax, k10 = ay * stride + bx;
          const k01 = by * stride + ax, k11 = by * stride + bx;
          const inv = 1 / cnt;
          const ml = (sL[k11] - sL[k01] - sL[k10] + sL[k00]) * inv;
          const v = (sL2[k11] - sL2[k01] - sL2[k10] + sL2[k00]) * inv - ml * ml;
          if (v < bestVar) {
            bestVar = v;
            bestR = (sR[k11] - sR[k01] - sR[k10] + sR[k00]) * inv;
            bestG = (sG[k11] - sG[k01] - sG[k10] + sG[k00]) * inv;
            bestB = (sB[k11] - sB[k01] - sB[k10] + sB[k00]) * inv;
          }
        }
        let localStr = strength;
        let fineW = 0;
        let lap = 0;
        {
          const lc = 0.299 * sd[i] + 0.587 * sd[i + 1] + 0.114 * sd[i + 2];
          lap = Math.abs(4 * lc - lumAt(x - 1, y) - lumAt(x + 1, y) - lumAt(x, y - 1) - lumAt(x, y + 1));
          if (detailProtect > 0.01) {
            fineW = smooth(16, 54, lap);
            localStr = strength * (1 - detailProtect * fineW);
          }
        }
        const midLum = clamp((0.299 * bestR + 0.587 * bestG + 0.114 * bestB) / 255);
        const skyCalm = 1 - smooth(0.84, 0.96, midLum) * 0.72;
        const midWeight = clamp(0.30 + 0.70 * (1 - Math.abs(midLum - 0.48) * 1.65), 0.12, 1.0) * skyCalm;
        // Cold-press watercolor paper valleys catch slightly more pigment at soft wash transitions (`水彩紙の目地溜まり`)
        const edgeCatch = 1 + 0.65 * smooth(2.5, 16, lap) * (1 - fineW);
        const th = nTooth
          ? ((nTooth(x * 0.31, y * 0.27) * 0.62 + nTooth(x * 0.68 + 11.3, y * 0.64 - 7.1) * 0.38) - 0.5) * toothAmt * midWeight * edgeCatch * (1 - fineW * 0.75) * 255
          : 0;
        // Subtle painterly pigment warmth & anisotropic brush modulation on smooth areas (`smoothW`),
        // eliminating flat "SVG vector" gradients while preserving crisp lineart, eyes, and mullions (`fineW`).
        let pr = 0, pg = 0, pb = 0;
        if (nWash && midLum > 0.06 && midLum < 0.97) {
          const smoothW = (1 - fineW * 0.85) * midWeight * pigment * strength;
          const uRot = x * 0.86 - y * 0.51;
          const vRot = x * 0.51 + y * 0.86;
          const broad = (nWash(x * 0.022, y * 0.022) - 0.5) * 2;
          const brush = (nWash(uRot * 0.045 + 17.3, vRot * 0.18 - 9.1) - 0.5) * 2;
          const shift = (broad * 0.55 + brush * 0.45) * smoothW;
          pr = shift * 7.5;
          pg = shift * 4.5;
          pb = -shift * 5.0;
        }
        od[i] = clamp(Math.round(sd[i] + (bestR - sd[i]) * localStr + th + pr), 0, 255);
        od[i + 1] = clamp(Math.round(sd[i + 1] + (bestG - sd[i + 1]) * localStr + th + pg), 0, 255);
        od[i + 2] = clamp(Math.round(sd[i + 2] + (bestB - sd[i + 2]) * localStr + th + pb), 0, 255);
        od[i + 3] = sd[i + 3];
      }
    }
    cx.putImageData(out, 0, 0);
  }

  function applyImpasto(c, rawOpts = {}, seed = 1) {
    if (!rawOpts) return;
    const opts = typeof rawOpts === 'number' ? { strength: rawOpts } : rawOpts === true ? {} : rawOpts;
    const strength = clamp(Number(opts.strength ?? 0.45), 0, 1.5);
    if (strength <= 0.01) return;
    const W = c.width, H = c.height;
    if (W < 4 || H < 4) return;
    const [lx, ly] = paintDirection(opts.light, [-0.72, -0.69]);
    const ox = Math.round(clamp(lx * 1.4, -2, 2)) || -1;
    const oy = Math.round(clamp(ly * 1.4, -2, 2)) || -1;
    const weaveAmt = clamp(Number(opts.weave ?? 0.35), 0, 1) * 5.2;
    const nWeave = weaveAmt > 0.05 ? noise2(seed * 97 + 31) : null;
    const cx = c.getContext('2d');
    const img = cx.getImageData(0, 0, W, H);
    const d = img.data;
    const lum = new Float32Array(W * H);
    for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
      lum[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    }
    const gain = strength * 0.22, cap = 5 + strength * 7;
    for (let y = 0; y < H; y++) {
      const yA = clamp(y + oy, 0, H - 1), yB = clamp(y - oy, 0, H - 1);
      for (let x = 0; x < W; x++) {
        const idx = y * W + x, p = idx * 4;
        if (d[p + 3] < 12) continue;
        const xA = clamp(x + ox, 0, W - 1), xB = clamp(x - ox, 0, W - 1);
        const relief = clamp((lum[yA * W + xA] - lum[yB * W + xB]) * gain, -cap, cap);
        const midW = 1 - Math.abs(lum[idx] / 255 - 0.5) * 1.35;
        const wv = nWeave ? (nWeave(x / 7, y / 1.7) + nWeave(x / 1.7 + 40, y / 7) - 1) * weaveAmt * clamp(midW, 0.18, 1) : 0;
        const lift = relief + wv;
        d[p] = clamp(Math.round(d[p] + lift * 1.04), 0, 255);
        d[p + 1] = clamp(Math.round(d[p + 1] + lift), 0, 255);
        d[p + 2] = clamp(Math.round(d[p + 2] + lift * 0.94), 0, 255);
      }
    }
    cx.putImageData(img, 0, 0);
  }

  /** Changes to the pixels of a canvas: levels, hue, saturation, lightness, contrast, warmth, blur, sharpen, grain, vignette, posterise, painterly, impasto, bloom, chromatic. */
  function adjust(c, a, tile, seed) {
    if (!a) return;
    if (a.painterly) applyPainterly(c, a.painterly, seed);
    if (a.impasto) applyImpasto(c, a.impasto, seed);
    const W = c.width;
    const H = c.height;
    const cx = c.getContext('2d');
    if (a.blur) {
      if (tile) {
        const pad = Math.min(Math.max(W, H), Math.ceil(a.blur * 3) + 4);
        const big = canvas(W + pad * 2, H + pad * 2);
        const bx = big.getContext('2d');
        for (const ox of [-W, 0, W])
          for (const oy of [-H, 0, H]) bx.drawImage(c, pad + ox, pad + oy);
        const tmp = canvas(W, H);
        const tx = tmp.getContext('2d');
        tx.filter = `blur(${a.blur}px)`;
        tx.drawImage(big, -pad, -pad);
        cx.clearRect(0, 0, W, H);
        cx.drawImage(tmp, 0, 0);
      } else {
        const blurred = blurClamped(c, a.blur);
        cx.clearRect(0, 0, W, H);
        cx.drawImage(blurred, 0, 0);
      }
    }
    const img = cx.getImageData(0, 0, W, H);
    const d = img.data;
    const lv = a.levels;
    const black = lv?.black ?? 0;
    const white = lv?.white ?? 255;
    const gamma = lv?.gamma ?? 1;
    const contrast = a.contrast ?? 0;
    const sat = a.saturation ?? 0;
    const light = a.lightness ?? 0;
    const hue = (a.hue ?? 0) / 360;
    const warm = a.warmth ?? 0;
    const st = a.splitTone && typeof a.splitTone === 'object' ? a.splitTone : null;
    const stShadow = st?.shadow ? parseColor(st.shadow) : null;
    const stHigh = st?.highlight ? parseColor(st.highlight) : null;
    const stStrength = st ? clamp(st.strength ?? 0.28, 0, 1) : 0;
    const stPivot = st ? clamp(0.5 + (st.balance ?? 0), 0.1, 0.9) : 0.5;
    const grain = a.grain ?? 0;
    const vig = a.vignette ?? 0;
    const post = a.posterize ?? 0;
    const sCurve = clamp(Number(a.sCurve ?? 0), -0.5, 0.8);
    const chromaCap = a.chromaCap !== undefined ? clamp(Number(a.chromaCap), 0.2, 1) : 0;
    const n = grain ? noise2(seed * 5 + 3) : null;
    const src = a.sharpen ? new Uint8ClampedArray(d) : null;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (!d[i + 3]) continue;
        let r = d[i];
        let g = d[i + 1];
        let b = d[i + 2];
        if (src) {
          // Unsharp: each pixel against the mean of its four neighbours.
          const at = (dx, dy, k) => {
            const xx = tile ? (x + dx + W) % W : clamp(x + dx, 0, W - 1);
            const yy = tile ? (y + dy + H) % H : clamp(y + dy, 0, H - 1);
            return src[(yy * W + xx) * 4 + k];
          };
          const s = a.sharpen;
          r += s * (r - (at(-1, 0, 0) + at(1, 0, 0) + at(0, -1, 0) + at(0, 1, 0)) / 4);
          g += s * (g - (at(-1, 0, 1) + at(1, 0, 1) + at(0, -1, 1) + at(0, 1, 1)) / 4);
          b += s * (b - (at(-1, 0, 2) + at(1, 0, 2) + at(0, -1, 2) + at(0, 1, 2)) / 4);
        }
        if (lv) {
          const f = (v) => 255 * Math.pow(clamp((v - black) / Math.max(1, white - black)), 1 / gamma);
          r = f(r);
          g = f(g);
          b = f(b);
        }
        if (contrast) {
          const k = 1 + contrast;
          r = (r - 128) * k + 128;
          g = (g - 128) * k + 128;
          b = (b - 128) * k + 128;
        }
        if (sCurve) {
          // Photographic luminance S-curve (`トーンカーブ`): deepens shadow floor & lifts highlights cleanly without hue skew
          const lum = clamp((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255);
          const targetLum = lum + sCurve * (lum * (1 - lum) * (lum - 0.5) * 2.6);
          const ratio = lum > 0.004 ? clamp(targetLum, 0, 1) / lum : 1;
          const k = clamp(ratio, 0.55, 1.45);
          r *= k; g *= k; b *= k;
        }
        if (warm) {
          r += warm * 22;
          b -= warm * 22;
          g += warm * 6;
        }
        if (sat || light || hue || chromaCap) {
          let [h, s, l] = rgbToHsl(clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255));
          h = (h + hue + 1) % 1;
          if (sat) s = clamp(s * (1 + sat));
          if (chromaCap > 0 && s > chromaCap && l < 0.78) {
            const softOver = chromaCap + (s - chromaCap) * (0.28 + 0.52 * smooth(0.56, 0.78, l));
            s = clamp(softOver);
          }
          if (light) l = clamp(l + light * (light > 0 ? 1 - l : l));
          [r, g, b] = hslToRgb(h, s, l);
        }
        if (stStrength > 0 && (stShadow || stHigh)) {
          const lum = clamp((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255);
          if (stShadow) {
            const ws = (1 - smooth(0.04, stPivot, lum)) * stStrength;
            const k = 0.32 + 0.92 * lum;
            r += (stShadow[0] * k - r) * ws;
            g += (stShadow[1] * k - g) * ws;
            b += (stShadow[2] * k - b) * ws;
          }
          if (stHigh) {
            const wh = smooth(stPivot, 0.96, lum) * stStrength;
            const k = 0.55 + 0.45 * lum;
            r += (stHigh[0] * k - r) * wh;
            g += (stHigh[1] * k - g) * wh;
            b += (stHigh[2] * k - b) * wh;
          }
        }
        if (vig) {
          const dx = x / W - 0.5;
          const dy = y / H - 0.5;
          const k = 1 - vig * smooth(0.15, 0.75, Math.hypot(dx, dy) * 1.25);
          r *= k;
          g *= k;
          b *= k;
        }
        if (n) {
          const v = ((tile ? fbm(n, x, y, 2, 1, W, H, true) : n(x * 0.9, y * 0.9)) - 0.5) * grain * 255;
          r += v;
          g += v;
          b += v;
        }
        if (post) {
          const q = 255 / Math.max(1, post - 1);
          r = Math.round(r / q) * q;
          g = Math.round(g / q) * q;
          b = Math.round(b / q) * q;
        }
        // Filmic gouache gamut toe & highlight shoulder: prevents neon RGB shadow clipping (e.g. #001080) and flat 255 channel walls
        if (a.filmic !== false && !post && (lv || contrast || sat || stStrength > 0 || a.filmic === true)) {
          const cr = Math.max(0, r), cg = Math.max(0, g), cb = Math.max(0, b);
          const lum = (0.2126 * cr + 0.7152 * cg + 0.0722 * cb) / 255;
          const maxC = Math.max(cr, cg, cb), minC = Math.min(cr, cg, cb);
          if (lum < 0.22 && maxC > 8) {
            const chroma = (maxC - minC) / maxC;
            if (chroma > 0.74) {
              const pull = ((chroma - 0.74) / 0.26) * (1 - lum / 0.22) * 0.52;
              const neut = lum * 255;
              r = cr + (neut - cr) * pull;
              g = cg + (neut - cg) * pull;
              b = cb + (neut - cb) * pull;
            }
          }
          if (maxC > 242) {
            const over = (maxC - 242) * 0.24;
            r = Math.min(255, r + over * (r < maxC ? 1 : 0.35));
            g = Math.min(255, g + over * (g < maxC ? 1 : 0.35));
            b = Math.min(255, b + over * (b < maxC ? 1 : 0.35));
          }
        }
        d[i] = clamp(r, 0, 255);
        d[i + 1] = clamp(g, 0, 255);
        d[i + 2] = clamp(b, 0, 255);
      }
    }
    cx.putImageData(img, 0, 0);
    const bl = typeof a.bloom === 'number' ? { strength: a.bloom } : a.bloom && typeof a.bloom === 'object' ? a.bloom : null;
    if (bl && (bl.strength ?? 0.35) > 0) {
      const strength = clamp(bl.strength ?? 0.35, 0, 2);
      const thresh = clamp(bl.threshold ?? 0.76, 0, 0.99);
      const rad = Math.max(2, Number(bl.radius ?? Math.round(Math.max(W, H) * 0.028)));
      const tint = bl.tint ? parseColor(bl.tint) : [255, 255, 255];
      const bw = Math.max(8, W >> 1);
      const bh = Math.max(8, H >> 1);
      const hi = canvas(bw, bh);
      const hx = hi.getContext('2d');
      hx.drawImage(c, 0, 0, bw, bh);
      const hd = hx.getImageData(0, 0, bw, bh);
      const hp = hd.data;
      for (let k = 0; k < hp.length; k += 4) {
        const lum = ((0.2126 * hp[k] + 0.7152 * hp[k + 1] + 0.0722 * hp[k + 2]) / 255) * (hp[k + 3] / 255);
        const w = smooth(Math.max(0, thresh - 0.1), Math.min(1, thresh + 0.18), lum);
        hp[k] = Math.round(((hp[k] * 0.35 + tint[0] * 0.65) * w));
        hp[k + 1] = Math.round(((hp[k + 1] * 0.35 + tint[1] * 0.65) * w));
        hp[k + 2] = Math.round(((hp[k + 2] * 0.35 + tint[2] * 0.65) * w));
        hp[k + 3] = 255;
      }
      hx.putImageData(hd, 0, 0);
      for (const [rScale, alpha] of [[0.10, strength * 0.36], [0.24, strength * 0.46], [0.62, strength * 0.58]]) {
        const blurC = canvas(bw, bh);
        const bx = blurC.getContext('2d');
        bx.filter = `blur(${Math.max(1, rad * rScale)}px)`;
        bx.drawImage(hi, 0, 0);
        cx.save();
        cx.globalCompositeOperation = 'screen';
        cx.globalAlpha = clamp(alpha);
        cx.imageSmoothingQuality = 'high';
        cx.drawImage(blurC, 0, 0, W, H);
        cx.restore();
      }
      // Edge-aware anime `撮影` Light-Wrap (`逆光ハレーション`): wraps bright sky/lantern light across adjacent dark foreground edges without washing out midtones
      if (a.lightWrap !== false) {
        const wrapStrength = clamp(Number(typeof a.lightWrap === 'number' ? a.lightWrap : strength * 0.72), 0, 1.2);
        if (wrapStrength > 0.02) {
          const wrapHalf = canvas(bw, bh);
          const wx = wrapHalf.getContext('2d');
          wx.filter = `blur(${Math.max(1.5, Math.min(9, rad * 0.18))}px)`;
          wx.drawImage(hi, 0, 0);
          const wrapFull = canvas(W, H);
          const wfx = wrapFull.getContext('2d');
          wfx.imageSmoothingQuality = 'high';
          wfx.drawImage(wrapHalf, 0, 0, W, H);
          const wd = wfx.getImageData(0, 0, W, H).data;
          const curImg = cx.getImageData(0, 0, W, H);
          const cd = curImg.data;
          for (let k = 0; k < cd.length; k += 4) {
            if (cd[k + 3] < 8) continue;
            const wr = wd[k], wg = wd[k + 1], wb = wd[k + 2];
            const wLum = (0.2126 * wr + 0.7152 * wg + 0.0722 * wb) / 255;
            if (wLum <= 0.04) continue;
            const fgLum = (0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2]) / 255;
            if (fgLum >= 0.50) continue;
            const wrapK = clamp(wLum * 1.25, 0, 0.48) * (1 - smooth(0.10, 0.50, fgLum)) * wrapStrength;
            cd[k] = clamp(Math.round(cd[k] + (Math.max(cd[k], wr) - cd[k]) * wrapK), 0, 255);
            cd[k + 1] = clamp(Math.round(cd[k + 1] + (Math.max(cd[k + 1], wg) - cd[k + 1]) * wrapK), 0, 255);
            cd[k + 2] = clamp(Math.round(cd[k + 2] + (Math.max(cd[k + 2], wb) - cd[k + 2]) * wrapK), 0, 255);
          }
          cx.putImageData(curImg, 0, 0);
        }
      }
    }
    const chrom = Number(a.chromatic ?? 0);
    if (chrom > 0 && W >= 8 && H >= 8) {
      const snap = cx.getImageData(0, 0, W, H);
      const sd = snap.data;
      const out = cx.createImageData(W, H);
      const od = out.data;
      const hx = W * 0.5, hy = H * 0.5;
      const sampleCh = (fx, fy, ch) => {
        const x0 = clamp(Math.floor(fx), 0, W - 1), x1 = clamp(x0 + 1, 0, W - 1);
        const y0 = clamp(Math.floor(fy), 0, H - 1), y1 = clamp(y0 + 1, 0, H - 1);
        const tx = clamp(fx - x0), ty = clamp(fy - y0);
        const i00 = (y0 * W + x0) * 4 + ch, i10 = (y0 * W + x1) * 4 + ch;
        const i01 = (y1 * W + x0) * 4 + ch, i11 = (y1 * W + x1) * 4 + ch;
        return (sd[i00] * (1 - tx) + sd[i10] * tx) * (1 - ty) + (sd[i01] * (1 - tx) + sd[i11] * tx) * ty;
      };
      for (let y = 0; y < H; y++) {
        const ny = (y - hy) / hy;
        for (let x = 0; x < W; x++) {
          const nx = (x - hx) / hx;
          const r2 = nx * nx + ny * ny;
          const i = (y * W + x) * 4;
          if (r2 < 0.02) {
            od[i] = sd[i]; od[i + 1] = sd[i + 1]; od[i + 2] = sd[i + 2]; od[i + 3] = sd[i + 3];
            continue;
          }
          const sh = chrom * r2;
          od[i] = Math.round(sampleCh(x - nx * sh, y - ny * sh, 0));
          od[i + 1] = sd[i + 1];
          od[i + 2] = Math.round(sampleCh(x + nx * sh, y + ny * sh, 2));
          od[i + 3] = sd[i + 3];
        }
      }
      cx.putImageData(out, 0, 0);
    }
    if (a.inkpress && typeof applyInkpress === 'function') applyInkpress(c, a.inkpress === true ? {} : a.inkpress, seed);
    if (a.engrave && typeof applyEngrave === 'function') applyEngrave(c, a.engrave === true ? {} : a.engrave, seed);
    if (a.halftone && typeof applyHalftone === 'function') applyHalftone(c, a.halftone === true ? {} : a.halftone);
    if (a.gradeForUi && typeof applyGradeForUi === 'function') applyGradeForUi(c, a.gradeForUi === true ? {} : a.gradeForUi, seed);
  }

  /**
   * Anime cel & character-in-scene relighting pass (`作画 + 環境光統合 + 撮影`) on a painted subject layer:
   * - `ambient` / `unify`: Multiply-submerges daytime local colors into the scene's shadow atmosphere first,
   * - crisp directional `shadow` (`1影`) with chromatic subsurface terminator (`明暗境界`),
   * - curvature-modulated `rim` highlight (`リムライト`, swelling on light-facing contours & zero on shadow side),
   * - soft airbrushed `bounce` reflected light (`反射光`) lifting shadow undersides for 3D volume,
   * - `transmit` (`透過光`) bleeding bright background light through thin hair/cloth edges,
   * - `trace` (`色トレス`) warming/lifting dark ink lines near bright edges, and optional `lostEdge` shadow softening.
   */
  function applyCel(layerC, bgC, rawCel) {
    if (!rawCel) return;
    const cel = rawCel === true ? {} : rawCel;
    const W = layerC.width, H = layerC.height;
    const cx = layerC.getContext('2d');
    const img = cx.getImageData(0, 0, W, H);
    const d = img.data;
    const snap = new Uint8ClampedArray(d);
    const bgD = bgC ? bgC.getContext('2d').getImageData(0, 0, W, H).data : null;

    const ptLight = Array.isArray(cel.light) && cel.light.length >= 2 ? [Number(cel.light[0]), Number(cel.light[1])] : null;
    const ang = ((Number(cel.light ?? -60)) * Math.PI) / 180;
    const dirUx = Math.cos(ang), dirUy = Math.sin(ang);

    const ambRgb = cel.ambient ? parseColor(cel.ambient) : (cel.shadow ? parseColor(cel.shadow) : [48, 60, 88]);
    const ambStr = clamp(Number(cel.ambientStrength ?? (typeof cel.unify === 'number' ? cel.unify : cel.unify ? 0.45 : (cel.ambient ? 0.42 : 0))), 0, 1);
    const keepBright = clamp(Number(cel.keepEmissive ?? 0.93), 0.5, 1.1);
    const shRgb = cel.shadow ? parseColor(cel.shadow) : [38, 48, 72];
    const shStr = clamp(Number(cel.shadowStrength ?? 0.36), 0, 1);
    const shDepth = Math.max(2, Number(cel.shadowDepth ?? 14));
    const rimRgb = cel.rim ? parseColor(cel.rim) : [245, 250, 255];
    const rimW = Math.max(1, Number(cel.rimWidth ?? 2.6));
    const rimStr = clamp(Number(cel.rimStrength ?? 0.88), 0, 1);
    const bounceRgb = cel.bounce ? parseColor(cel.bounce) : null;
    const bounceStr = clamp(Number(cel.bounceStrength ?? (bounceRgb ? 0.32 : 0)), 0, 1);
    const bounceDir = (() => {
      const bd = cel.bounceDir;
      if (Array.isArray(bd) && bd.length >= 2) {
        const l = Math.hypot(Number(bd[0]), Number(bd[1])) || 1;
        return [Number(bd[0]) / l, Number(bd[1]) / l];
      }
      const words = { right: 0, down: 90, left: 180, up: -90, 'lower-left': 135, 'lower-right': 45, 'upper-left': -135, 'upper-right': -45 };
      const deg = typeof bd === 'string' && bd in words ? words[bd] : Number(bd ?? 90);
      const rad = ((Number.isFinite(deg) ? deg : 90) * Math.PI) / 180;
      return [Math.cos(rad), Math.sin(rad)];
    })();
    const bounceDepth = Math.max(6, Number(cel.bounceDepth ?? 22));
    const traceStr = clamp(Number(cel.trace ?? 0.52), 0, 1);
    const transStr = clamp(Number(cel.transmit ?? 0.42), 0, 1);
    const lostStr = clamp(Number(cel.lostEdge ?? 0), 0, 1);

    const alphaAt = (px, py) => {
      const ix = clamp(Math.round(px), 0, W - 1);
      const iy = clamp(Math.round(py), 0, H - 1);
      return snap[(iy * W + ix) * 4 + 3] / 255;
    };
    const rawA = (bounceStr > 0 || lostStr > 0) ? (() => {
      const arr = new Float32Array(W * H);
      for (let k = 0; k < W * H; k++) arr[k] = snap[k * 4 + 3] / 255;
      return arr;
    })() : null;
    const bounceBlur = bounceStr > 0 && rawA ? blurAlpha(rawA, W, H, Math.min(18, Math.max(4, bounceDepth * 0.45)), false) : null;
    const lostBlur = lostStr > 0 && rawA ? blurAlpha(rawA, W, H, 2.2, false) : null;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const a = snap[i + 3] / 255;
        if (a <= 0.02) continue;
        let ux = dirUx, uy = dirUy;
        if (ptLight) {
          const dx = ptLight[0] - x, dy = ptLight[1] - y;
          const dl = Math.max(1, Math.hypot(dx, dy));
          ux = dx / dl; uy = dy / dl;
        }
        // Outward contour normal from alpha gradient so rim light & lost edges follow real silhouette curvature
        const gx = alphaAt(x - 2, y) - alphaAt(x + 2, y);
        const gy = alphaAt(x, y - 2) - alphaAt(x, y + 2);
        const gl = Math.hypot(gx, gy);
        const nx = gl > 0.015 ? gx / gl : 0;
        const ny = gl > 0.015 ? gy / gl : 0;
        const ndotl = gl > 0.015 ? nx * ux + ny * uy : 0;

        let r = snap[i], g = snap[i + 1], b = snap[i + 2];
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

        // Environment Multiply tone unification (`環境光乗算統一`): grounds daytime local pigments into dusk/night/backlit lighting
        if (ambStr > 0) {
          const emissiveGuard = 1 - smooth(keepBright - 0.06, keepBright + 0.04, lum);
          const uk = ambStr * emissiveGuard;
          r = r * (1 - uk) + (r * ambRgb[0] / 255) * uk;
          g = g * (1 - uk) + (g * ambRgb[1] / 255) * uk;
          b = b * (1 - uk) + (b * ambRgb[2] / 255) * uk;
        }

        const aToward = alphaAt(x + ux * rimW, y + uy * rimW);
        const aFarToward = alphaAt(x + ux * shDepth, y + uy * shDepth);
        const aAway = alphaAt(x - ux * shDepth * 0.85, y - uy * shDepth * 0.85);

        // 1影 cel shadow with crisp anti-aliased edge + chromatic subsurface terminator (`明暗境界の彩度帯`)
        if (shStr > 0) {
          const celMask = smooth(0.74, 0.88, aFarToward) * smooth(0.78, 0.62, aAway);
          if (celMask > 0.01) {
            const termBand = 4 * celMask * (1 - celMask);
            if (termBand > 0.08 && cel.terminator !== false) {
              const [th, ts, tl] = rgbToHsl(clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255));
              const warmRgb = cel.terminator && typeof cel.terminator === 'string'
                ? parseColor(cel.terminator)
                : hslToRgb((th + 0.985) % 1, clamp(ts * 1.38 + 0.14), clamp(tl * 0.94));
              const tb = termBand * 0.36 * shStr;
              r += (warmRgb[0] - r) * tb;
              g += (warmRgb[1] - g) * tb;
              b += (warmRgb[2] - b) * tb;
            }
            const sk = shStr * 0.85 * celMask;
            r = r * (1 - sk) + (r * shRgb[0] / 255) * sk;
            g = g * (1 - sk) + (g * shRgb[1] / 255) * sk;
            b = b * (1 - sk) + (b * shRgb[2] / 255) * sk;
          }
        }

        // Soft ambient bounce light (`反射光`) lifting shadow undersides facing floor/fire/water
        if (bounceStr > 0 && bounceRgb && bounceBlur) {
          const aBOut = alphaAt(x + bounceDir[0] * bounceDepth, y + bounceDir[1] * bounceDepth);
          const aBIn = alphaAt(x - bounceDir[0] * bounceDepth * 0.55, y - bounceDir[1] * bounceDepth * 0.55);
          const nearBounceEdge = clamp((aBIn - aBOut) * 1.15, 0, 1) * (1 - smooth(0.15, 0.85, bounceBlur[y * W + x] * 0.72));
          if (nearBounceEdge > 0.01) {
            const bk = nearBounceEdge * bounceStr * 0.65;
            r += (Math.min(255, r * 0.55 + bounceRgb[0] * 0.82) - r) * bk;
            g += (Math.min(255, g * 0.55 + bounceRgb[1] * 0.82) - g) * bk;
            b += (Math.min(255, b * 0.55 + bounceRgb[2] * 0.82) - b) * bk;
          }
        }

        // Subsurface light transmission (透過光) from bright background through thin/edge regions
        if (transStr > 0 && bgD) {
          const br = bgD[i], bg = bgD[i + 1], bb = bgD[i + 2];
          const bgLum = (0.2126 * br + 0.7152 * bg + 0.0722 * bb) / 255;
          if (bgLum > 0.62) {
            const pxn = -uy, pyn = ux;
            const thin = 1 - clamp(alphaAt(x + pxn * 9, y + pyn * 9) * alphaAt(x - pxn * 9, y - pyn * 9));
            const edgeBleed = 1 - clamp(alphaAt(x + ux * 6, y + uy * 6));
            const tk = clamp(Math.max(thin * 0.75, edgeBleed * 0.85)) * smooth(0.62, 0.96, bgLum) * transStr;
            r += (br - r) * tk;
            g += (bg - g) * tk;
            b += (bb - b) * tk;
          }
        }

        // Curvature-modulated backlit silhouette rim highlight (never a uniform 360° vector stroke)
        if (rimStr > 0 && aToward < 0.62) {
          const curv = gl > 0.015 ? smooth(0.06, 0.72, ndotl) : 0.72;
          const rk = smooth(0.62, 0.14, aToward) * curv * rimStr;
          if (rk > 0.005) {
            r += (rimRgb[0] - r) * rk;
            g += (rimRgb[1] - g) * rk;
            b += (rimRgb[2] - b) * rk;
          }
        }

        // 色トレス (iro-trace): lift harsh dark linework near silhouette / lit exterior
        if (traceStr > 0 && lum < 0.26) {
          const minN = Math.min(alphaAt(x - 2, y), alphaAt(x + 2, y), alphaAt(x, y - 2), alphaAt(x, y + 2));
          if (minN < 0.75) {
            const target = bgD ? [bgD[i] * 0.55 + rimRgb[0] * 0.45, bgD[i + 1] * 0.55 + rimRgb[1] * 0.45, bgD[i + 2] * 0.55 + rimRgb[2] * 0.45] : rimRgb;
            const ck = (1 - lum / 0.26) * (1 - minN) * traceStr;
            r += (target[0] - r) * ck;
            g += (target[1] - g) * ck;
            b += (target[2] - b) * ck;
          }
        }

        // Optional shadow-side lost-edge dissolution (`虚实柔边`): softly trims tight shadow border without outward halo
        if (lostStr > 0 && lostBlur && ndotl < -0.18 && a < 0.96) {
          const lw = smooth(-0.18, -0.78, ndotl) * lostStr * 0.65;
          d[i + 3] = clamp(Math.round((a + (lostBlur[y * W + x] - a) * lw) * 255), 0, 255);
        }

        d[i] = clamp(r, 0, 255);
        d[i + 1] = clamp(g, 0, 255);
        d[i + 2] = clamp(b, 0, 255);
      }
    }
    cx.putImageData(img, 0, 0);
  }
