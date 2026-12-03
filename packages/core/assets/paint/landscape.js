  // ============================================================================
  // En-plein-air geological ridges, stratified cliffs & wind-combed meadows
  // ============================================================================

  function createLandscape(ctx) {
    const { W, H, seed, dirOf, bounds, inside, clipTo, resample, polyOf } = ctx;

    /**
     * En-plein-air geological mountain ridges, stratified limestone cliffs & mossy mesa ledges (`s.ridge` / `s.cliff`).
     * Subdivides sparse skyline control points into natural craggy facets with directional light vs sky-bounce shadow planes,
     * sedimentary strata fissures, overhanging emerald turf/snow mantles, and built-in atmospheric perspective haze.
     */
    function ridge(layer, rawItem) {
      const item = rawItem && typeof rawItem === 'object' ? rawItem : {};
      const rrnd = rng((Number(item.seed ?? seed) * 2246822519 + 3266489917) >>> 0);
      const rn = noise2((Number(item.seed ?? seed) * 29 + 13) | 0);
      const baseY = Number(item.baseY ?? item.bottom ?? H);
      let pts = Array.isArray(item.profile) ? item.profile
        : Array.isArray(item.peaks) ? item.peaks
          : Array.isArray(item.points) ? item.points : null;
      if (!pts || pts.length < 2) {
        pts = [[0, baseY * 0.62], [W * 0.28, baseY * 0.42], [W * 0.58, baseY * 0.52], [W * 0.82, baseY * 0.36], [W, baseY * 0.56]];
      }
      pts = pts.map((p) => [Number(p[0]), Number(p[1])]).sort((a, b) => a[0] - b[0]);

      const cragAmp = clamp(Number(item.crags ?? item.roughness ?? 0.55), 0, 1.5);
      let crest = pts.slice();
      for (let pass = 0; pass < 3; pass++) {
        const next = [crest[0]];
        const scale = pass === 0 ? 0.18 : pass === 1 ? 0.09 : 0.045;
        for (let i = 0; i < crest.length - 1; i++) {
          const a = crest[i], b = crest[i + 1];
          const span = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (span > 18) {
            const mx = (a[0] + b[0]) * 0.5 + (rrnd() - 0.5) * span * 0.12 * cragAmp;
            const my = (a[1] + b[1]) * 0.5 + (rn(mx * 0.012, pass * 3.7) * 2 - 1) * span * scale * cragAmp;
            next.push([mx, clamp(my, -H * 0.1, baseY - 2)]);
          }
          next.push(b);
        }
        crest = next;
      }

      const haze = clamp(Number(item.haze ?? 0), 0, 0.95);
      const hazeCol = parseColor(item.hazeColor ?? '#cfe4f2');
      const applyHaze = (rgb, k = 1) => mixRgb(rgb, hazeCol, clamp(haze * k, 0, 0.95));
      const litCol = applyHaze(parseColor(item.lit ?? '#d7c39c'), 0.72);
      const midCol = applyHaze(parseColor(item.mid ?? item.color ?? '#8b837d'), 0.85);
      const shdCol = applyHaze(parseColor(item.shadow ?? '#475b78'), 0.92);
      const dirL = dirOf(item.light ?? -42, [-0.68, -0.73]);
      const lightFromLeft = dirL[0] <= 0;

      const cx = layer.getContext('2d');
      cx.save();
      cx.globalAlpha = clamp(Number(item.opacity ?? 1));

      const minY = Math.min(...crest.map((p) => p[1]));
      const baseGrad = cx.createLinearGradient(0, minY, 0, baseY);
      baseGrad.addColorStop(0, rgbCss(shdCol, 1));
      baseGrad.addColorStop(0.68, rgbCss(mixRgb(shdCol, midCol, 0.32), 1));
      baseGrad.addColorStop(1, rgbCss(mixRgb(shdCol, hazeCol, clamp(0.22 + haze * 0.55, 0, 0.92)), 1));
      cx.beginPath();
      cx.moveTo(crest[0][0], baseY);
      for (const p of crest) cx.lineTo(p[0], p[1]);
      cx.lineTo(crest[crest.length - 1][0], baseY);
      cx.closePath();
      cx.fillStyle = baseGrad;
      cx.fill();
      cx.clip();

      const anchors = [0];
      for (let i = 1; i < crest.length - 1; i++) {
        const yPrev = crest[i - 1][1], yCur = crest[i][1], yNext = crest[i + 1][1];
        const isExtrema = (yCur <= yPrev && yCur <= yNext) || (yCur >= yPrev && yCur >= yNext);
        if (isExtrema || crest[i][0] - crest[anchors[anchors.length - 1]][0] > Math.max(42, W * 0.055)) {
          anchors.push(i);
        }
      }
      if (anchors[anchors.length - 1] !== crest.length - 1) anchors.push(crest.length - 1);

      const ribs = anchors.map((idx) => {
        const p = crest[idx];
        const hSpan = Math.max(12, baseY - p[1]);
        const slant = (rn(p[0] * 0.008, p[1] * 0.008) - 0.48) * hSpan * 0.45 + (lightFromLeft ? hSpan * 0.08 : -hSpan * 0.08);
        const mx = p[0] + slant * 0.46 + (rrnd() - 0.5) * 14;
        const my = p[1] + hSpan * (0.44 + rrnd() * 0.14);
        const bx = p[0] + slant;
        return { idx, top: p, mid: [mx, my], bot: [bx, baseY + 4] };
      });

      for (let r = 0; r < ribs.length - 1; r++) {
        const A = ribs[r], B = ribs[r + 1];
        const slope = (B.top[1] - A.top[1]) / Math.max(4, B.top[0] - A.top[0]);
        const facesSun = lightFromLeft ? slope < 0.06 : slope > -0.06;
        const steep = clamp(Math.abs(slope), 0, 1.4);
        const fCol = facesSun
          ? mixRgb(midCol, litCol, clamp(0.45 + steep * 0.42 + (rrnd() - 0.5) * 0.14, 0.18, 0.96))
          : mixRgb(midCol, shdCol, clamp(0.42 + steep * 0.45 + (rrnd() - 0.5) * 0.14, 0.22, 0.95));
        const fGrad = cx.createLinearGradient(0, Math.min(A.top[1], B.top[1]), 0, baseY);
        fGrad.addColorStop(0, rgbCss(fCol, 0.94));
        fGrad.addColorStop(0.72, rgbCss(mixRgb(fCol, shdCol, 0.28), 0.86));
        fGrad.addColorStop(1, rgbCss(mixRgb(fCol, hazeCol, clamp(0.28 + haze * 0.52, 0, 0.92)), 0.72));

        cx.beginPath();
        cx.moveTo(A.top[0], A.top[1]);
        for (let k = A.idx + 1; k <= B.idx; k++) cx.lineTo(crest[k][0], crest[k][1]);
        cx.lineTo(B.mid[0], B.mid[1]);
        cx.lineTo(B.bot[0], B.bot[1]);
        cx.lineTo(A.bot[0], A.bot[1]);
        cx.lineTo(A.mid[0], A.mid[1]);
        cx.closePath();
        cx.fillStyle = fGrad;
        cx.fill();

        if (facesSun && haze < 0.72) {
          cx.strokeStyle = rgbCss(mixRgb(litCol, [255, 250, 232], 0.35), (1 - haze) * 0.55);
          cx.lineWidth = 1.4;
          cx.beginPath();
          cx.moveTo(A.top[0], A.top[1]);
          cx.lineTo(A.mid[0], A.mid[1]);
          cx.lineTo(A.bot[0], A.bot[1]);
          cx.stroke();
        }
      }

      const strataAmt = item.strata === false ? 0 : clamp(Number(item.strata === true ? 0.55 : (item.strata ?? 0.42)), 0, 1);
      if (strataAmt > 0.04) {
        const tilt = Number(item.strataAngle ?? -9) * (Math.PI / 180);
        const dyTilt = Math.tan(tilt) * W;
        const count = Math.round(clamp((baseY - minY) / 15, 6, 36) * (0.65 + strataAmt * 0.7));
        for (let s = 0; s < count; s++) {
          const y0 = minY + ((s + rrnd() * 0.7) / count) * (baseY - minY) - dyTilt * 0.35;
          const isLitVein = s % 3 === 0;
          cx.strokeStyle = rgbCss(isLitVein ? mixRgb(litCol, midCol, 0.4) : mixRgb(shdCol, [20, 26, 38], 0.35), strataAmt * (isLitVein ? 0.22 : 0.32) * (1 - haze * 0.65));
          cx.lineWidth = 1 + rrnd() * 2.4;
          cx.beginPath();
          for (let x = 0; x <= W; x += 28) {
            const wy = y0 + (x / Math.max(1, W)) * dyTilt + (rn(x * 0.015, s * 2.1) - 0.5) * 14;
            if (x === 0) cx.moveTo(x, wy);
            else cx.lineTo(x, wy);
          }
          cx.stroke();
        }
      }

      const hasTurf = Boolean(item.turf);
      const hasSnow = Boolean(item.snow);
      if (hasTurf || hasSnow) {
        const capStrength = clamp(Number((hasSnow ? item.snow : item.turf) === true ? 0.78 : (hasSnow ? item.snow : item.turf)), 0.1, 1);
        const capLit = applyHaze(parseColor(hasSnow ? (item.snowColor ?? '#f5f8fc') : (item.turfLit ?? '#b8d157')), 0.68);
        const capMid = applyHaze(parseColor(hasSnow ? '#dce7f4' : (item.turfColor ?? '#5b9648')), 0.78);
        const capShd = applyHaze(parseColor(hasSnow ? '#8ea6c8' : (item.turfShadow ?? '#2d6157')), 0.86);
        const snowCutY = item.snowLine !== undefined ? Number(item.snowLine) : minY + (baseY - minY) * 0.45;

        for (let i = 0; i < crest.length - 1; i++) {
          const a = crest[i], b = crest[i + 1];
          const dx = b[0] - a[0], dy = b[1] - a[1];
          if (dx < 1) continue;
          const absSlope = Math.abs(dy / dx);
          if (absSlope > 1.35) continue;
          if (hasSnow && Math.min(a[1], b[1]) > snowCutY) continue;
          const thick = clamp((1.35 - absSlope) * 16 * capStrength * (0.65 + rrnd() * 0.6), 3, 28);
          const sunFacing = lightFromLeft ? dy <= dx * 0.18 : dy >= -dx * 0.18;
          const cTop = sunFacing ? capLit : capMid;
          const cUnder = sunFacing ? capMid : capShd;
          cx.fillStyle = rgbCss(mixRgb(shdCol, [18, 24, 34], 0.35), 0.45 * (1 - haze * 0.6));
          cx.beginPath();
          cx.moveTo(a[0], a[1] + thick * 0.55);
          cx.lineTo(b[0], b[1] + thick * 0.55);
          cx.lineTo(b[0], b[1] + thick * 1.15);
          cx.lineTo(a[0], a[1] + thick * 1.15);
          cx.closePath();
          cx.fill();

          cx.fillStyle = rgbCss(cUnder, 0.95);
          cx.beginPath();
          cx.moveTo(a[0] - 1, a[1] - 1);
          cx.lineTo(b[0] + 1, b[1] - 1);
          const midHangX = (a[0] + b[0]) * 0.5;
          const midHangY = (a[1] + b[1]) * 0.5 + thick * (0.85 + rrnd() * 0.45);
          cx.lineTo(b[0] + 1, b[1] + thick * 0.68);
          cx.quadraticCurveTo(midHangX, midHangY, a[0] - 1, a[1] + thick * 0.68);
          cx.closePath();
          cx.fill();

          cx.fillStyle = rgbCss(cTop, 0.92);
          cx.beginPath();
          cx.moveTo(a[0] - 1, a[1] - 1.5);
          cx.lineTo(b[0] + 1, b[1] - 1.5);
          cx.lineTo(b[0] + 1, b[1] + thick * 0.36);
          cx.lineTo(a[0] - 1, a[1] + thick * 0.36);
          cx.closePath();
          cx.fill();
        }
      }
      cx.restore();
    }

    /**
     * En-plein-air wind-combed meadow & rolling grassy hills (`s.meadow`), inspired by Zelda: Breath of the Wild & Ghibli.
     * Combines sunlit chartreuse-emerald ground undulation, drifting cerulean-teal cloud shadows, an optional perspective-widening
     * earthen trail with grass overhanging its verges, thousands of perspective-foreshortened wind-gust grass blades, and wildflower drifts.
     */
    function meadow(layer, rawItem) {
      const item = rawItem && typeof rawItem === 'object' ? rawItem : {};
      const mrnd = rng((Number(item.seed ?? seed) * 1597334677 + 3812015801) >>> 0);
      const mn = noise2((Number(item.seed ?? seed) * 37 + 19) | 0);

      let poly = null;
      if (typeof item.path === 'string') poly = polyOf(item.path);
      else if (Array.isArray(item.region) && item.region.length >= 3) poly = item.region.map((p) => [Number(p[0]), Number(p[1])]);
      const yTop = poly ? Math.min(...poly.map((p) => p[1])) : Number(item.y0 ?? item.horizonY ?? H * 0.52);
      const yBot = poly ? Math.max(...poly.map((p) => p[1])) : Number(item.y1 ?? H);
      const xLeft = poly ? Math.min(...poly.map((p) => p[0])) : Number(item.x0 ?? 0);
      const xRight = poly ? Math.max(...poly.map((p) => p[0])) : Number(item.x1 ?? W);
      if (!poly) poly = [[xLeft, yTop], [xRight, yTop], [xRight, yBot], [xLeft, yBot]];
      const horizonY = Number(item.horizonY ?? (yTop - (yBot - yTop) * 0.08));
      const spanH = Math.max(16, yBot - yTop);

      const rawCols = item.colors;
      const cCloudShd = parseColor(Array.isArray(rawCols) && rawCols[0] ? rawCols[0] : (item.cloudShadowColor ?? '#285c5b'));
      const cDeep = parseColor(Array.isArray(rawCols) && rawCols[1] ? rawCols[1] : '#3f7c4c');
      const cMid = parseColor(Array.isArray(rawCols) && rawCols[2] ? rawCols[2] : '#6aa64d');
      const cLit = parseColor(Array.isArray(rawCols) && rawCols[3] ? rawCols[3] : '#b8cf56');
      const cGlint = parseColor(Array.isArray(rawCols) && rawCols[4] ? rawCols[4] : '#e4eb88');
      const wind = clamp(Number(item.wind ?? 0.58), -1.6, 1.6);
      const cloudShadowAmt = item.cloudShadow === false ? 0 : clamp(Number(item.cloudShadow === true ? 0.65 : (item.cloudShadow ?? 0.55)), 0, 1);
      const density = clamp(Number(item.density ?? 1.0), 0.3, 1.8);

      const cx = layer.getContext('2d');
      cx.save();
      cx.globalAlpha = clamp(Number(item.opacity ?? 1));
      cx.beginPath();
      cx.moveTo(poly[0][0], poly[0][1]);
      for (let i = 1; i < poly.length; i++) cx.lineTo(poly[i][0], poly[i][1]);
      cx.closePath();
      cx.clip();

      const bgGrad = cx.createLinearGradient(0, yTop, 0, yBot);
      bgGrad.addColorStop(0, rgbCss(mixRgb(cLit, [205, 228, 214], 0.25), 1));
      bgGrad.addColorStop(0.38, rgbCss(mixRgb(cMid, cLit, 0.45), 1));
      bgGrad.addColorStop(0.76, rgbCss(cMid, 1));
      bgGrad.addColorStop(1, rgbCss(mixRgb(cDeep, cMid, 0.35), 1));
      cx.fillStyle = bgGrad;
      cx.fillRect(xLeft - 4, yTop - 4, (xRight - xLeft) + 8, spanH + 8);

      const bandRows = 26;
      for (let r = 0; r < bandRows; r++) {
        const t = r / (bandRows - 1);
        const persp = Math.pow(t, 1.45);
        const y = yTop + persp * spanH;
        const patchH = Math.max(8, (spanH / bandRows) * (0.9 + t * 2.1));
        for (let c = 0; c < 9; c++) {
          const px = xLeft + ((c + (mrnd() - 0.5) * 0.7) / 8) * (xRight - xLeft);
          const pw = ((xRight - xLeft) / 5.2) * (0.7 + mrnd() * 0.8);
          const nVal = mn(px * 0.0032 + t * 1.4, persp * 3.1);
          const isShadow = cloudShadowAmt > 0.05 && nVal < 0.42 * cloudShadowAmt + 0.16;
          const col = isShadow ? cCloudShd : (nVal > 0.62 ? cLit : cMid);
          const g = cx.createRadialGradient(px, y, pw * 0.05, px, y, pw);
          g.addColorStop(0, rgbCss(col, isShadow ? 0.52 * cloudShadowAmt : 0.42));
          g.addColorStop(1, rgbCss(col, 0));
          cx.save();
          cx.translate(px, y);
          cx.scale(1, clamp(patchH / Math.max(12, pw), 0.08, 0.48));
          cx.fillStyle = g;
          cx.beginPath();
          cx.arc(0, 0, pw, 0, Math.PI * 2);
          cx.fill();
          cx.restore();
        }
      }

      const rawTrail = item.trail ?? item.road;
      let trailSamples = null;
      if (Array.isArray(rawTrail) && rawTrail.length >= 2) {
        const tObj = typeof item.trailOpts === 'object' && item.trailOpts ? item.trailOpts : {};
        const dirtLit = parseColor(tObj.lit ?? '#d8c298');
        const dirtMid = parseColor(tObj.color ?? '#b3956c');
        const dirtShd = parseColor(tObj.shadow ?? '#7b644a');
        const farW = Number(tObj.farWidth ?? 7);
        const nearW = Number(tObj.nearWidth ?? Math.max(46, W * 0.075));
        trailSamples = resample(rawTrail.map((p) => [Number(p[0]), Number(p[1])]), 6, false, true);
        if (trailSamples.length >= 2) {
          const leftVerge = [], rightVerge = [], leftCore = [], rightCore = [];
          for (const s of trailSamples) {
            const depth = clamp((s.y - horizonY) / Math.max(24, yBot - horizonY), 0.04, 1.25);
            const hw = (farW + Math.pow(depth, 1.65) * (nearW - farW)) * (0.88 + mn(s.x * 0.02, s.y * 0.02) * 0.28) * 0.5;
            const nx = -s.ty, ny = s.tx * 0.38;
            leftVerge.push([s.x + nx * hw * 1.32, s.y + ny * hw * 1.32]);
            rightVerge.push([s.x - nx * hw * 1.32, s.y - ny * hw * 1.32]);
            leftCore.push([s.x + nx * hw, s.y + ny * hw]);
            rightCore.push([s.x - nx * hw, s.y - ny * hw]);
          }
          cx.fillStyle = rgbCss(mixRgb(dirtMid, cLit, 0.38), 0.72);
          cx.beginPath();
          cx.moveTo(leftVerge[0][0], leftVerge[0][1]);
          for (let i = 1; i < leftVerge.length; i++) cx.lineTo(leftVerge[i][0], leftVerge[i][1]);
          for (let i = rightVerge.length - 1; i >= 0; i--) cx.lineTo(rightVerge[i][0], rightVerge[i][1]);
          cx.closePath();
          cx.fill();

          const tGrad = cx.createLinearGradient(0, yTop, 0, yBot);
          tGrad.addColorStop(0, rgbCss(mixRgb(dirtLit, [215, 226, 224], 0.25), 0.92));
          tGrad.addColorStop(0.55, rgbCss(dirtLit, 0.95));
          tGrad.addColorStop(1, rgbCss(dirtMid, 0.98));
          cx.fillStyle = tGrad;
          cx.beginPath();
          cx.moveTo(leftCore[0][0], leftCore[0][1]);
          for (let i = 1; i < leftCore.length; i++) cx.lineTo(leftCore[i][0], leftCore[i][1]);
          for (let i = rightCore.length - 1; i >= 0; i--) cx.lineTo(rightCore[i][0], rightCore[i][1]);
          cx.closePath();
          cx.fill();

          for (let i = 2; i < trailSamples.length; i += 2) {
            const s = trailSamples[i];
            const depth = clamp((s.y - horizonY) / Math.max(24, yBot - horizonY), 0.05, 1.2);
            const hw = (farW + Math.pow(depth, 1.65) * (nearW - farW)) * 0.5;
            if (mrnd() > 0.35) {
              const side = (mrnd() - 0.5) * 1.9;
              const px = s.x - s.ty * hw * side;
              const py = s.y + (mrnd() - 0.5) * 4 * depth;
              const pr = Math.max(1.1, (1.8 + mrnd() * 3.8) * depth);
              cx.fillStyle = rgbCss(mrnd() > 0.45 ? mixRgb(dirtLit, [242, 240, 228], 0.45) : dirtShd, 0.78);
              cx.beginPath();
              cx.ellipse(px, py, pr * 1.35, pr * 0.65, 0.2, 0, Math.PI * 2);
              cx.fill();
            }
          }
        }
      }
      const onTrailCenter = (x, y) => {
        if (!trailSamples) return false;
        const depth = clamp((y - horizonY) / Math.max(24, yBot - horizonY), 0.04, 1.25);
        const coreR = (5 + Math.pow(depth, 1.65) * 34) * 0.42;
        for (let i = 0; i < trailSamples.length; i += 3) {
          const dx = x - trailSamples[i].x, dy = y - trailSamples[i].y;
          if (dx * dx + dy * dy * 3.2 < coreR * coreR) return true;
        }
        return false;
      };

      const areaScale = clamp(((xRight - xLeft) * spanH) / (1600 * 480), 0.25, 2.2);
      const tuftCount = Math.round(2400 * density * areaScale);
      for (let i = 0; i < tuftCount; i++) {
        const u = mrnd();
        const v = Math.pow(mrnd(), 0.78);
        const gx = xLeft + u * (xRight - xLeft);
        const gy = yTop + v * spanH;
        if (onTrailCenter(gx, gy)) continue;

        const depth = clamp((gy - horizonY) / Math.max(24, yBot - horizonY), 0.05, 1.2);
        const gustWave = Math.sin(gx * 0.0085 - gy * 0.022 + mn(gx * 0.004, gy * 0.006) * 5.2);
        const cloudField = mn(gx * 0.0032 + v * 1.4, Math.pow(v, 1.45) * 3.1);
        const inCloudShd = cloudShadowAmt > 0.05 && cloudField < 0.42 * cloudShadowAmt + 0.16;

        const bladeH = (2.6 + Math.pow(depth, 1.45) * 26) * (0.72 + mrnd() * 0.62);
        const bladeW = Math.max(0.85, (0.9 + depth * 3.1) * (0.75 + mrnd() * 0.5));
        const bend = (wind + gustWave * 0.36) * bladeH * 0.58;

        let bCol;
        if (inCloudShd) {
          bCol = gustWave > 0.55 ? mixRgb(cCloudShd, cMid, 0.38) : mixRgb(cCloudShd, cDeep, 0.45);
        } else if (gustWave > 0.58) {
          bCol = mixRgb(cLit, cGlint, clamp((gustWave - 0.58) * 1.4 + (mrnd() - 0.3) * 0.25, 0, 0.88));
        } else if (gustWave > -0.15) {
          bCol = mixRgb(cMid, cLit, clamp(0.35 + gustWave * 0.55 + (mrnd() - 0.5) * 0.2, 0.05, 0.92));
        } else {
          bCol = mixRgb(cDeep, cMid, clamp(0.45 + (mrnd() - 0.5) * 0.35, 0.1, 0.85));
        }

        if (depth < 0.22) {
          cx.fillStyle = rgbCss(mixRgb(bCol, [205, 226, 215], (0.22 - depth) * 1.4), 0.58);
          cx.fillRect(gx - bladeH * 0.9, gy, bladeH * 1.8, Math.max(1, bladeW * 0.75));
        } else {
          cx.fillStyle = rgbCss(bCol, clamp(0.68 + depth * 0.26, 0.65, 0.95));
          cx.beginPath();
          cx.moveTo(gx - bladeW * 0.5, gy);
          cx.quadraticCurveTo(gx + bend * 0.34 - bladeW * 0.18, gy - bladeH * 0.55, gx + bend, gy - bladeH);
          cx.quadraticCurveTo(gx + bend * 0.44 + bladeW * 0.28, gy - bladeH * 0.48, gx + bladeW * 0.5, gy);
          cx.closePath();
          cx.fill();
        }
      }

      if (item.gusts !== false) {
        const gustStreaks = Math.round(16 * density * areaScale);
        for (let g = 0; g < gustStreaks; g++) {
          const vt = 0.18 + Math.pow(mrnd(), 0.9) * 0.74;
          const sy = yTop + vt * spanH;
          const sx = xLeft + mrnd() * (xRight - xLeft);
          if (mn(sx * 0.0032 + vt * 1.4, Math.pow(vt, 1.45) * 3.1) < 0.42 * cloudShadowAmt + 0.14) continue;
          const len = (55 + vt * 165) * (0.7 + mrnd() * 0.6);
          const sw = 0.8 + vt * 2.1;
          const sGrad = cx.createLinearGradient(sx - len * 0.5, sy, sx + len * 0.5, sy - wind * 14 * vt);
          sGrad.addColorStop(0, rgbCss(cGlint, 0));
          sGrad.addColorStop(0.5, rgbCss(cGlint, 0.32));
          sGrad.addColorStop(1, rgbCss(cGlint, 0));
          cx.strokeStyle = sGrad;
          cx.lineWidth = sw;
          cx.beginPath();
          cx.moveTo(sx - len * 0.5, sy + wind * 6 * vt);
          cx.quadraticCurveTo(sx, sy - 6 * vt, sx + len * 0.5, sy - wind * 10 * vt);
          cx.stroke();
        }
      }

      if (item.flowers) {
        const fObj = typeof item.flowers === 'object' && !Array.isArray(item.flowers) ? item.flowers : {};
        const rawFCols = Array.isArray(item.flowers) ? item.flowers : (fObj.colors ?? ['#eef6ff', '#7ec8f8', '#f6dc6b', '#f29cb8']);
        const fCols = rawFCols.map(parseColor);
        const fDensity = clamp(Number(fObj.density ?? 1.0), 0.2, 2.5);
        const fCount = Math.round(280 * fDensity * areaScale);
        for (let f = 0; f < fCount; f++) {
          const u = mrnd(), v = 0.14 + Math.pow(mrnd(), 0.72) * 0.85;
          const fx = xLeft + u * (xRight - xLeft);
          const fy = yTop + v * spanH;
          if (onTrailCenter(fx, fy)) continue;
          const patch = mn(fx * 0.009 + 11.3, fy * 0.014 + 4.7);
          if (patch < 0.47) continue;
          const depth = clamp((fy - horizonY) / Math.max(24, yBot - horizonY), 0.08, 1.2);
          const colIdx = Math.floor(clamp((mn(fx * 0.005, fy * 0.005) * fCols.length), 0, fCols.length - 0.01));
          const fCol = fCols[colIdx];
          const inShd = cloudShadowAmt > 0.05 && mn(fx * 0.0032 + v * 1.4, Math.pow(v, 1.45) * 3.1) < 0.42 * cloudShadowAmt + 0.16;
          const pCol = inShd ? mixRgb(fCol, cCloudShd, 0.42) : fCol;
          const r = (0.9 + Math.pow(depth, 1.35) * 3.8) * (0.75 + mrnd() * 0.55);
          cx.fillStyle = rgbCss(pCol, clamp(0.72 + depth * 0.24, 0.7, 0.96));
          cx.beginPath();
          cx.ellipse(fx, fy - depth * 4, r * 1.25, r * 0.85, (mrnd() - 0.5) * 0.5, 0, Math.PI * 2);
          cx.fill();
          if (depth > 0.52 && r > 2.4) {
            cx.fillStyle = rgbCss([248, 214, 92], 0.88);
            cx.beginPath();
            cx.arc(fx, fy - depth * 4, r * 0.34, 0, Math.PI * 2);
            cx.fill();
          }
        }
      }
      cx.restore();
    }

    function paintField(layer, rawBox, fn) {
      if (typeof fn !== 'function') return null;
      let poly = null, x0 = 0, y0 = 0, bw = W, bh = H;
      if (Array.isArray(rawBox) && rawBox.length === 4 && typeof rawBox[0] === 'number') {
        x0 = clamp(Math.floor(rawBox[0]), 0, W); y0 = clamp(Math.floor(rawBox[1]), 0, H);
        bw = clamp(Math.ceil(rawBox[2]), 1, W - x0); bh = clamp(Math.ceil(rawBox[3]), 1, H - y0);
      } else if (Array.isArray(rawBox) && rawBox.length >= 3 && Array.isArray(rawBox[0])) {
        poly = rawBox;
        const [bx0, by0, bx1, by1] = bounds(poly);
        x0 = clamp(Math.floor(bx0), 0, W); y0 = clamp(Math.floor(by0), 0, H);
        bw = clamp(Math.ceil(bx1 - x0), 1, W - x0); bh = clamp(Math.ceil(by1 - y0), 1, H - y0);
      }
      const sub = canvas(bw, bh);
      const sx = sub.getContext('2d');
      const img = sx.createImageData(bw, bh);
      const d = img.data;
      for (let y = 0; y < bh; y++) {
        const py = y0 + y, v = bh > 1 ? y / (bh - 1) : 0;
        for (let x = 0; x < bw; x++) {
          const px = x0 + x;
          if (poly && !inside(poly, px, py)) continue;
          const res = fn(px, py, bw > 1 ? x / (bw - 1) : 0, v);
          if (!res) continue;
          const rgba = typeof res === 'string' ? parseColor(res) : res;
          const o = (y * bw + x) * 4;
          d[o] = clamp(Math.round(rgba[0]), 0, 255);
          d[o + 1] = clamp(Math.round(rgba[1]), 0, 255);
          d[o + 2] = clamp(Math.round(rgba[2]), 0, 255);
          const rawA = rgba.length > 3 ? rgba[3] : 255;
          d[o + 3] = clamp(Math.round(rawA <= 1 && rawA > 0 ? rawA * 255 : rawA), 0, 255);
        }
      }
      sx.putImageData(img, 0, 0);
      layer.getContext('2d').drawImage(sub, x0, y0);
      const at = (px, py) => {
        const ix = clamp(Math.round(px - x0), 0, bw - 1), iy = clamp(Math.round(py - y0), 0, bh - 1);
        const o = (iy * bw + ix) * 4;
        return [d[o], d[o + 1], d[o + 2], d[o + 3] / 255];
      };
      return { x0, y0, w: bw, h: bh, data: d, at };
    }

    function overpaint(layer, rawItem = {}) {
      const item = rawItem && typeof rawItem === 'object' ? rawItem : {};
      let poly = null, x0 = 0, y0 = 0, bw = W, bh = H;
      const reg = item.region ?? item.box;
      if (Array.isArray(reg) && reg.length === 4 && typeof reg[0] === 'number') {
        x0 = clamp(Math.floor(reg[0]), 0, W); y0 = clamp(Math.floor(reg[1]), 0, H);
        bw = clamp(Math.ceil(reg[2]), 1, W - x0); bh = clamp(Math.ceil(reg[3]), 1, H - y0);
      } else if (Array.isArray(reg) && reg.length >= 3 && Array.isArray(reg[0])) {
        poly = reg;
        const [bx0, by0, bx1, by1] = bounds(poly);
        x0 = clamp(Math.floor(bx0), 0, W); y0 = clamp(Math.floor(by0), 0, H);
        bw = clamp(Math.ceil(bx1 - x0), 1, W - x0); bh = clamp(Math.ceil(by1 - y0), 1, H - y0);
      }
      if (bw < 3 || bh < 3) return;
      const cx = layer.getContext('2d');
      const snap = item.field?.data && item.field.w === bw && item.field.h === bh
        ? item.field.data
        : cx.getImageData(x0, y0, bw, bh).data;
      const ornd = rng((Number(item.seed ?? seed) * 1664525 + 1013904223) >>> 0);
      const lenBase = Math.max(3, Number(item.length ?? item.size ?? 16));
      const widBase = Math.max(1.2, Number(item.width ?? lenBase * 0.26));
      const filaments = clamp(Math.round(Number(item.filaments ?? 4)), 1, 7);
      const density = clamp(Number(item.density ?? 1), 0.1, 3.5);
      const count = clamp(Math.round(Number(item.count ?? ((bw * bh) / Math.max(10, lenBase * widBase * 0.62)) * density)), 12, 3200);
      const jitter = clamp(Number(item.jitter ?? 0.08), 0, 0.35) * 255;
      const opac = clamp(Number(item.opacity ?? 0.58), 0.05, 1);
      const preserveEdges = item.preserveEdges !== false;
      const defaultAngle = item.angle !== undefined ? (Number(item.angle) * Math.PI) / 180 : -0.18;
      const lum = (ix, iy) => {
        const o = (clamp(iy, 0, bh - 1) * bw + clamp(ix, 0, bw - 1)) * 4;
        return 0.299 * snap[o] + 0.587 * snap[o + 1] + 0.114 * snap[o + 2];
      };
      cx.save();
      if (poly && item.clip !== false) clipTo(cx, poly);
      cx.lineCap = 'round';
      for (let i = 0; i < count; i++) {
        const lx = 1 + ornd() * (bw - 2), ly = 1 + ornd() * (bh - 2);
        const px = x0 + lx, py = y0 + ly;
        if (poly && !inside(poly, px, py)) continue;
        const ix = lx | 0, iy = ly | 0, o = (iy * bw + ix) * 4;
        const a = snap[o + 3] / 255;
        if (a < 0.15) continue;
        const gx = lum(ix + 2, iy) - lum(ix - 2, iy);
        const gy = lum(ix, iy + 2) - lum(ix, iy - 2);
        const gMag = Math.hypot(gx, gy);
        if (preserveEdges && gMag > 95) continue;
        const ang = (gMag > 6 ? Math.atan2(gy, gx) + Math.PI * 0.5 : defaultAngle) + (ornd() - 0.5) * 0.28;
        const len = lenBase * (0.72 + ornd() * 0.56), wid = widBase * (0.78 + ornd() * 0.44);
        const ca = Math.cos(ang), sa = Math.sin(ang), nx = -sa, ny = ca;
        const j = (ornd() - 0.5) * 2 * jitter, warm = (ornd() - 0.5) * jitter * 0.55;
        cx.strokeStyle = rgbCss([clamp(snap[o] + j + warm, 0, 255), clamp(snap[o + 1] + j, 0, 255), clamp(snap[o + 2] + j - warm, 0, 255)], clamp(a * opac * (0.65 + ornd() * 0.35), 0.04, 0.95));
        for (let f = 0; f < filaments; f++) {
          const u = filaments > 1 ? f / (filaments - 1) - 0.5 : 0;
          const off = (u + (ornd() - 0.5) * 0.25) * wid;
          const hl = len * (0.42 + ornd() * 0.16), bow = (ornd() - 0.5) * wid * 0.48;
          cx.lineWidth = Math.max(0.7, (wid / filaments) * (0.85 + ornd() * 0.45));
          cx.beginPath();
          cx.moveTo(px - ca * hl + nx * off, py - sa * hl + ny * off);
          cx.quadraticCurveTo(px + nx * (off + bow), py + ny * (off + bow), px + ca * hl + nx * off, py + sa * hl + ny * off);
          cx.stroke();
        }
      }
      cx.restore();
    }

    function rain(layer, item = {}) {
      const rRand = rng((seed * 1999 + Math.round(Number(item.seed ?? 0)) * 37) >>> 0);
      const rawAng = Number.isFinite(Number(item.angle)) ? Number(item.angle) : 79;
      const angDeg = Math.abs(rawAng) <= 42 ? 90 - rawAng : rawAng;
      const ang = (angDeg * Math.PI) / 180;
      const ux = Math.cos(ang), uy = Math.sin(ang);
      const density = clamp(Number.isFinite(Number(item.density)) ? Number(item.density) : 1.0, 0.05, 4.0);
      const count = Math.round(clamp(Number.isFinite(Number(item.count)) ? Number(item.count) : ((W * H) / 4800) * density, 12, 900));
      const lenRange = Array.isArray(item.length) && item.length.length >= 2
        ? [Math.max(4, Number(item.length[0]) || 24), Math.max(6, Number(item.length[1]) || 60)]
        : null;
      const baseLen = lenRange ? (lenRange[0] + lenRange[1]) * 0.5 : (Number.isFinite(Number(item.length)) ? Number(item.length) : Math.hypot(W, H) * 0.055);
      const col = parseColor(item.color ?? '#dcebf9');
      const hiCol = parseColor(item.highlight ?? '#ffffff');
      const baseOp = clamp(Number.isFinite(Number(item.opacity)) ? Number(item.opacity) : 0.46, 0.04, 1);
      const cx = layer.getContext('2d');
      cx.save();
      if (Array.isArray(item.clip) && item.clip.length >= 3) clipTo(cx, item.clip);
      cx.lineCap = 'round';
      for (let i = 0; i < count; i++) {
        const tier = rRand(), depthK = tier < 0.58 ? 0.52 : tier < 0.90 ? 1.0 : 1.65;
        const x0 = rRand() * (W + 120) - 60, y0 = rRand() * (H + 120) - 60;
        const rawL = lenRange ? (lenRange[0] + rRand() * (lenRange[1] - lenRange[0])) : baseLen * (0.68 + rRand() * 0.65);
        const len = Math.max(3, rawL * depthK), x1 = x0 + ux * len, y1 = y0 + uy * len;
        const grad = cx.createLinearGradient(x0, y0, x1, y1);
        const cUse = tier > 0.86 ? hiCol : col;
        const pkOp = clamp(baseOp * (tier < 0.58 ? 0.45 : tier < 0.90 ? 0.85 : 1.15) * (0.65 + rRand() * 0.5), 0.03, 0.95);
        grad.addColorStop(0, rgbCss(cUse, 0));
        grad.addColorStop(0.62, rgbCss(cUse, pkOp * 0.72));
        grad.addColorStop(0.92, rgbCss(hiCol, pkOp));
        grad.addColorStop(1, rgbCss(cUse, 0));
        cx.strokeStyle = grad;
        cx.lineWidth = tier < 0.58 ? 0.75 : tier < 0.90 ? 1.15 : 1.75;
        cx.beginPath(); cx.moveTo(x0, y0); cx.lineTo(x1, y1); cx.stroke();
      }
      if (item.ripples !== false) {
        const ripObj = item.ripples && typeof item.ripples === 'object' ? item.ripples : null;
        const groundY = Number(ripObj?.y0 ?? ripObj?.groundY ?? item.groundY ?? item.rippleY ?? H * 0.70);
        const groundY1 = Number(ripObj?.y1 ?? ripObj?.groundBottom ?? item.groundBottom ?? H * 0.99);
        const rawRipN = ripObj ? Number(ripObj.count ?? 22 * density) : (item.ripples === true ? 26 * density : Number(item.ripples ?? 22 * density));
        const rippleCount = Math.round(clamp(Number.isFinite(rawRipN) ? rawRipN : 22, 0, 140));
        const ripScale = clamp(Number(ripObj?.scale ?? item.rippleScale ?? 1.0) || 1.0, 0.25, 3.0);
        const aspect = clamp(Number(ripObj?.aspect ?? item.aspect ?? 0.24) || 0.24, 0.08, 0.6);
        for (let r = 0; r < rippleCount; r++) {
          const v = Math.pow(rRand(), 0.82), ry = groundY + v * Math.max(8, groundY1 - groundY), rx = rRand() * W;
          const perspK = (0.42 + 0.95 * v) * ripScale;
          const radX = (8 + rRand() * 24) * perspK, radY = Math.max(1.4, radX * aspect * (0.75 + 0.4 * v));
          const rOp = clamp(baseOp * (0.45 + 0.55 * v) * (0.55 + rRand() * 0.5), 0.05, 0.82);
          cx.strokeStyle = rgbCss(hiCol, rOp); cx.lineWidth = Math.max(0.7, 1.15 * perspK);
          cx.beginPath(); cx.ellipse(rx, ry, radX, radY, 0, 0, Math.PI * 2); cx.stroke();
          if (rRand() > 0.38) {
            cx.strokeStyle = rgbCss(col, rOp * 0.48); cx.lineWidth = Math.max(0.55, 0.8 * perspK);
            cx.beginPath(); cx.ellipse(rx, ry, radX * 1.55, radY * 1.55, 0, 0, Math.PI * 2); cx.stroke();
          }
          if (rRand() > 0.55) {
            cx.fillStyle = rgbCss(hiCol, Math.min(0.92, rOp * 1.25));
            cx.beginPath(); cx.ellipse(rx, ry - 2.5 * perspK, 1.1 * perspK, 2.0 * perspK, 0, 0, Math.PI * 2); cx.fill();
          }
        }
      }
      cx.restore();
    }

    return { ridge, meadow, rain, paintField, overpaint };
  }
