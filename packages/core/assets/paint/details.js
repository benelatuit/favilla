  // =====================================================================
  // LIVING-FORM SURFACE DETAILS & PAINTERLY SHADING (`details.js`)
  //   - tufts / locks / feathers / fur: UNIFIED-VOLUME scalloped mass + flowing brush streaks + outer `溜まり` ink
  //   - iris: expressive pro anime eyes (bold hooded lash, luminous translucent lower iris) + animal slit & round owl eyes
  //   - celShade: TRUE one-sided hard-to-soft watercolor/cel shadow with chromatic SSS border & pigment mura
  // =====================================================================

  function createDetails({ W, H, seed, canvas, dirOf, sampleOrganic, drawCalligraphicInk, polyFromShape, traceSamples, boundsOfSamples, traceMaskContours }) {

    // ---------- UNIFIED-VOLUME organic hair locks, feathered wings, fur ruffs & petals (`s.tufts`) ----------

    function tufts(layer, rawSpine, opts = {}) {
      if (!Array.isArray(rawSpine) || rawSpine.length < 2) return;
      const style = String(opts.style ?? opts.kind ?? 'hair').toLowerCase();
      const spine = sampleOrganic(rawSpine, { closed: false, tension: 0.5, step: 3 });
      if (spine.length < 2) return;

      const trnd = rng((seed * 1315423911 + Math.round(spine[0].x * 17 + spine[0].y * 31) + (opts.seed ?? 0) * 97) >>> 0);
      const count = Math.max(2, Math.round(Number(opts.count ?? (style === 'feather' ? 9 : style === 'fur' ? 14 : 7))));
      const lenSpec = opts.length ?? (style === 'feather' ? [52, 82] : style === 'fur' ? [16, 28] : [65, 115]);
      const [minL, maxL] = Array.isArray(lenSpec) ? [Number(lenSpec[0]), Number(lenSpec[1] ?? lenSpec[0])] : [Number(lenSpec) * 0.72, Number(lenSpec) * 1.18];
      const wSpec = opts.width ?? (style === 'feather' ? [22, 34] : style === 'fur' ? [10, 18] : [26, 48]);
      const [minW, maxW] = Array.isArray(wSpec) ? [Number(wSpec[0]), Number(wSpec[1] ?? wSpec[0])] : [Number(wSpec) * 0.72, Number(wSpec) * 1.25];
      const curl = Number(opts.curl ?? (style === 'hair' ? 0.20 : style === 'feather' ? 0.14 : 0.16));
      const sway = Number(opts.sway ?? 0.18);
      const spreadDeg = Number(opts.spread ?? (style === 'fur' ? 20 : 12));
      const cols = Array.isArray(opts.colors) && opts.colors.length
        ? opts.colors.map((c) => parseColor(c))
        : [
          parseColor(opts.color ?? '#eef4ff'),
          parseColor(opts.mid ?? opts.color ?? '#cddcf2'),
          parseColor(opts.tip ?? opts.shadow ?? '#8fa2c9'),
        ];
      const cRoot = cols[0];
      const cMid = cols[Math.min(1, cols.length - 1)];
      const cTip = cols[cols.length - 1];
      const shCol = opts.shadow ? parseColor(opts.shadow) : hslToRgb(...(() => {
        const [h, s, l] = rgbToHsl(cTip[0], cTip[1], cTip[2]);
        return [(h + 0.04) % 1, clamp(s * 1.15 + 0.06), clamp(l * 0.72)];
      })());
      const defaultOut = style === 'fur' ? null : {
        color: rgbCss(hslToRgb(...(() => {
          const [h, s, l] = rgbToHsl(cTip[0], cTip[1], cTip[2]);
          return [(h + 0.03) % 1, clamp(s * 0.7 + 0.08), clamp(l * 0.30, 0.08, 0.24)];
        })())),
        width: 1.85,
      };
      const outOpt = opts.outline === false ? null : (opts.outline !== undefined ? opts.outline : defaultOut);
      const lightDir = dirOf(opts.light ?? -55, [-0.55, -0.83]);
      const targetPt = Array.isArray(opts.toward) && opts.toward.length >= 2 ? opts.toward.map(Number) : null;
      const fixedDir = opts.dir !== undefined ? dirOf(opts.dir, [0, 1]) : null;
      const sideSign = opts.side === 'left' || opts.side === -1 ? -1 : 1;
      const rootMerge = opts.rootMerge !== false;
      const wisps = Number(opts.wisps ?? (style === 'hair' ? Math.min(5, Math.ceil(count * 0.5)) : 0));
      const skinTint = opts.translucent ? parseColor(typeof opts.translucent === 'string' ? opts.translucent : '#fce4e8') : null;
      const skinStrength = typeof opts.translucent === 'number' ? clamp(opts.translucent, 0, 0.85) : (opts.translucent ? 0.36 : 0);

      // Build ordered blades with pronounced `大・中・小` sculptural rhythm
      const blades = [];
      let minX = W, minY = H, maxX = 0, maxY = 0;
      const expand = (x, y) => {
        if (x < minX) minX = x; if (y < minY) minY = y;
        if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      };

      for (let i = 0; i < count; i++) {
        const tRaw = count === 1 ? 0.5 : i / (count - 1);
        const t = clamp(tRaw + (trnd() - 0.5) * (0.36 / count), 0.02, 0.98);
        const sIdx = Math.min(spine.length - 1, Math.round(t * (spine.length - 1)));
        const sp = spine[sIdx];

        const env = opts.envelope === 'grow' ? (0.50 + 0.50 * t)
          : opts.envelope === 'shrink' ? (1.0 - 0.50 * t)
          : opts.envelope === 'flat' ? 1.0
          : (0.72 + 0.28 * Math.sin(t * Math.PI));
        // Sculptural Big-Medium-Small grouping (never monotonous picket fence!)
        const rhythm = style === 'hair'
          ? (i % 3 === 1 ? 1.20 : i % 2 === 0 ? 0.92 : 0.72)
          : (i % 3 === 1 ? 1.10 : 0.92 + trnd() * 0.16);
        const wRhythm = style === 'hair'
          ? (i % 3 === 1 ? 1.26 : i % 2 === 0 ? 0.98 : 0.68)
          : (0.88 + trnd() * 0.28);
        const len = (minL + trnd() * (maxL - minL)) * env * rhythm;
        const w = (minW + trnd() * (maxW - minW)) * (0.78 + 0.22 * env) * wRhythm;

        let gx, gy;
        if (targetPt) {
          const dx = targetPt[0] - sp.x, dy = targetPt[1] - sp.y;
          const d = Math.hypot(dx, dy) || 1;
          gx = dx / d; gy = dy / d;
        } else if (fixedDir) {
          gx = fixedDir[0]; gy = fixedDir[1];
        } else {
          gx = sp.nx * sideSign; gy = sp.ny * sideSign;
        }
        const fanBias = (t - 0.5) * Number(opts.fan ?? (style === 'hair' ? 0.26 : 0.30));
        const jitA = ((trnd() - 0.5) * spreadDeg * Math.PI) / 180 + fanBias;
        const ca = Math.cos(jitA), sa = Math.sin(jitA);
        const dx = gx * ca - gy * sa;
        const dy = gx * sa + gy * ca;
        const px = -dy, py = dx;

        const bendSign = opts.curlDir !== undefined ? Math.sign(Number(opts.curlDir)) : (t < 0.5 ? 1 : -1);
        const cAmt = (curl * bendSign + (trnd() - 0.5) * sway) * len;

        const r0 = [sp.x, sp.y];
        const m1 = [sp.x + dx * len * 0.38 + px * cAmt * 0.25, sp.y + dy * len * 0.38 + py * cAmt * 0.25];
        const m2 = [sp.x + dx * len * 0.74 + px * cAmt * 0.68, sp.y + dy * len * 0.74 + py * cAmt * 0.68];
        const tip = [sp.x + dx * len + px * cAmt, sp.y + dy * len + py * cAmt];

        const hw = w * 0.52;
        const rootBack = [r0[0] - dx * len * 0.22, r0[1] - dy * len * 0.22];
        let contourPts;
        if (style === 'feather') {
          contourPts = [
            rootBack,
            [r0[0] + px * hw * 0.48, r0[1] + py * hw * 0.48],
            [m1[0] + px * hw * 0.96, m1[1] + py * hw * 0.96],
            [m2[0] + px * hw * 0.76, m2[1] + py * hw * 0.76],
            [tip[0] + px * hw * 0.24 - dx * len * 0.05, tip[1] + py * hw * 0.24 - dy * len * 0.05],
            tip,
            [tip[0] - px * hw * 0.24 - dx * len * 0.05, tip[1] - py * hw * 0.24 - dy * len * 0.05],
            [m2[0] - px * hw * 0.76, m2[1] - py * hw * 0.76],
            [m1[0] - px * hw * 0.96, m1[1] - py * hw * 0.96],
            [r0[0] - px * hw * 0.48, r0[1] - py * hw * 0.48],
          ];
        } else {
          // Sleek tapering organic lock / fur clump with rounded crown apex (zero flat top bars!)
          const midBulge = style === 'fur' ? 0.64 : 0.94;
          contourPts = [
            rootBack,
            [r0[0] + px * hw * 0.86, r0[1] + py * hw * 0.86],
            [m1[0] + px * hw * midBulge, m1[1] + py * hw * midBulge],
            [m2[0] + px * hw * 0.42, m2[1] + py * hw * 0.42],
            [tip[0], tip[1], { sharp: true }],
            [m2[0] - px * hw * 0.42, m2[1] - py * hw * 0.42],
            [m1[0] - px * hw * midBulge, m1[1] - py * hw * midBulge],
            [r0[0] - px * hw * 0.86, r0[1] - py * hw * 0.86],
          ];
        }
        const samples = sampleOrganic(contourPts, { closed: true, tension: 0.46, step: 2.2 });
        for (const p of samples) expand(p.x, p.y);
        const lit = clamp((dx * lightDir[0] + dy * lightDir[1]) * 0.45 + 0.55, 0.1, 1);
        blades.push({ r0, m1, m2, tip, len, w, dx, dy, px, py, samples, lit, t });
      }
      if (!blades.length || maxX <= minX || maxY <= minY) return;

      // For staggered overlapping plumage layers (e.g., folded owl wing coverts where individual shingles SHOULD show),
      // allow `layered: true`; otherwise fuse into ONE seamless painterly volume (the true pro anime hair/wing/fur secret!)
      const layered = opts.layered === true || (style === 'feather' && opts.unified !== true && count >= 10 && opts.rootMerge === false);

      const lx = layer.getContext('2d');
      if (layered) {
        // Layered individual sculpted plumage shingles (soft shadows + crisp outer tips, zero jagged roots)
        for (const b of blades) {
          lx.save();
          if (opts.dropShadow !== false) {
            lx.save();
            lx.translate(-lightDir[0] * 3.0, -lightDir[1] * 3.0);
            traceSamples(lx, b.samples, true);
            lx.fillStyle = rgbCss(shCol, 0.22);
            lx.fill();
            lx.restore();
          }
          traceSamples(lx, b.samples, true);
          const grad = lx.createLinearGradient(b.r0[0], b.r0[1], b.tip[0], b.tip[1]);
          grad.addColorStop(0, rgbCss(mixRgb(cRoot, [255, 255, 255], (b.lit - 0.5) * 0.14), 1));
          grad.addColorStop(0.58, rgbCss(mixRgb(cMid, shCol, (1 - b.lit) * 0.2), 1));
          grad.addColorStop(1, rgbCss(mixRgb(cTip, shCol, (1 - b.lit) * 0.26), 1));
          lx.fillStyle = grad;
          lx.fill();
          lx.restore();
          if (outOpt) {
            const oObj = typeof outOpt === 'string' ? { color: outOpt } : { ...outOpt };
            if (opts.light !== undefined && oObj.light === undefined) oObj.light = opts.light;
            drawCalligraphicInk(lx, b.samples, oObj, true);
          }
        }
        return;
      }

      // === PRO ILLUSTRATOR UNIFIED VOLUME PIPELINE (ZERO SHREDDED CARROT TRIANGLES!!) ===
      // 1. Build ONE continuous silhouette mask uniting the root band + all flowing tapered clumps
      const mask = canvas(W, H);
      const mx = mask.getContext('2d');
      mx.fillStyle = '#000';
      for (const b of blades) {
        traceSamples(mx, b.samples, true);
        mx.fill();
      }
      // Smoothly bridge adjacent roots along the spine so there are ZERO accidental pinholes at the base!
      if (blades.length >= 2) {
        mx.save();
        mx.lineCap = 'round';
        mx.lineJoin = 'round';
        mx.strokeStyle = '#000';
        mx.lineWidth = Math.max(8, (minW + maxW) * 0.42);
        mx.beginPath();
        mx.moveTo(blades[0].r0[0], blades[0].r0[1]);
        for (let i = 1; i < blades.length; i++) mx.lineTo(blades[i].r0[0], blades[i].r0[1]);
        mx.stroke();
        mx.restore();
      }

      // 2. Paint continuous painterly form shading + flowing watercolor/gouache brush ribbons INSIDE the unified volume
      const work = canvas(W, H);
      const wx = work.getContext('2d');
      const avgDx = blades.reduce((a, b) => a + b.dx, 0) / blades.length;
      const avgDy = blades.reduce((a, b) => a + b.dy, 0) / blades.length;
      const avgLen = blades.reduce((a, b) => a + b.len, 0) / blades.length;
      const spMid = spine[Math.floor(spine.length * 0.5)];

      // Broad base gradient across the ENTIRE unified mass (melts seamlessly into the crown when rootMerge is true!)
      const bg = wx.createLinearGradient(
        spMid.x - avgDx * avgLen * 0.20, spMid.y - avgDy * avgLen * 0.20,
        spMid.x + avgDx * avgLen * 1.05, spMid.y + avgDy * avgLen * 1.05,
      );
      if (rootMerge) {
        bg.addColorStop(0, rgbCss(cRoot, 0));
        bg.addColorStop(style === 'fur' ? 0.36 : 0.26, rgbCss(cRoot, 0.96));
      } else {
        bg.addColorStop(0, rgbCss(cRoot, 1));
      }
      bg.addColorStop(0.60, rgbCss(cMid, 1));
      bg.addColorStop(1, rgbCss(cTip, 1));
      wx.fillStyle = bg;
      wx.fillRect(minX - 6, minY - 6, maxX - minX + 12, maxY - minY + 12);

      // Directional painterly strand streaks & soft watercolor shadow pockets flowing along the volume
      for (let i = 0; i < blades.length; i++) {
        const b = blades[i];
        const sideSignL = (b.px * lightDir[0] + b.py * lightDir[1]) >= 0 ? -1 : 1;
        wx.save();
        wx.filter = `blur(${Math.max(2, b.w * 0.14).toFixed(1)}px)`;
        wx.strokeStyle = rgbCss(shCol, style === 'fur' ? 0.18 : 0.26);
        wx.lineWidth = Math.max(3, b.w * 0.26);
        wx.lineCap = 'round';
        wx.beginPath();
        wx.moveTo(b.r0[0] + b.px * sideSignL * b.w * 0.26, b.r0[1] + b.py * sideSignL * b.w * 0.26);
        wx.quadraticCurveTo(
          b.m1[0] + b.px * sideSignL * b.w * 0.22, b.m1[1] + b.py * sideSignL * b.w * 0.22,
          b.m2[0] + b.px * sideSignL * b.w * 0.14, b.m2[1] + b.py * sideSignL * b.w * 0.14,
        );
        wx.stroke();

        if (b.lit > 0.38) {
          wx.strokeStyle = `rgba(255,255,255,${(style === 'fur' ? 0.18 : 0.28 * b.lit).toFixed(2)})`;
          wx.lineWidth = Math.max(2, b.w * 0.18);
          wx.beginPath();
          wx.moveTo(b.r0[0] - b.px * sideSignL * b.w * 0.12 + b.dx * b.len * 0.12, b.r0[1] - b.py * sideSignL * b.w * 0.12 + b.dy * b.len * 0.12);
          wx.quadraticCurveTo(
            b.m1[0] - b.px * sideSignL * b.w * 0.10, b.m1[1] - b.py * sideSignL * b.w * 0.10,
            b.m2[0] - b.px * sideSignL * b.w * 0.04, b.m2[1] - b.py * sideSignL * b.w * 0.04,
          );
          wx.stroke();
        }
        wx.restore();
      }

      // Optional translucent tip skin-light bleed (`透け`)
      if (skinTint && skinStrength > 0.02) {
        wx.save();
        wx.globalCompositeOperation = 'source-over';
        const sg = wx.createLinearGradient(
          spMid.x + avgDx * avgLen * 0.45, spMid.y + avgDy * avgLen * 0.45,
          spMid.x + avgDx * avgLen * 1.05, spMid.y + avgDy * avgLen * 1.05,
        );
        sg.addColorStop(0, rgbCss(skinTint, 0));
        sg.addColorStop(0.55, rgbCss(skinTint, skinStrength * 0.65));
        sg.addColorStop(1, rgbCss(skinTint, skinStrength));
        wx.fillStyle = sg;
        wx.fillRect(minX - 6, minY - 6, maxX - minX + 12, maxY - minY + 12);
        wx.restore();
      }

      // Selective interior flow parting strokes painted INSIDE work BEFORE mask clipping (ZERO floating squiggles in air!)
      if (outOpt && style !== 'fur') {
        const wCol = typeof outOpt === 'string' ? outOpt : (outOpt.color ?? '#302b47');
        const baseInkW = Number((typeof outOpt === 'object' ? outOpt.width : 1.75) ?? 1.75);
        for (let i = 0; i < blades.length - 1; i++) {
          const a = blades[i], b = blades[i + 1];
          const vx = (a.m1[0] + b.m1[0]) * 0.5;
          const vy = (a.m1[1] + b.m1[1]) * 0.5;
          const span = Math.min(a.len, b.len) * 0.34;
          const p0 = [vx + a.dx * span * 0.55, vy + a.dy * span * 0.55];
          const p1 = [vx, vy];
          const p2 = [vx - a.dx * span * 0.65, vy - a.dy * span * 0.65];
          const pSamples = sampleOrganic([p0, p1, p2], { closed: false, step: 2.0 });
          drawCalligraphicInk(wx, pSamples, {
            color: wCol, width: baseInkW * 0.62, opacity: 0.52, taperStart: 0.72, taperEnd: 0.98, lightFade: 0.25, sketch: 0.12,
          }, false);
        }
      }

      // Clip continuous painterly volume cleanly to the unified silhouette mask!
      wx.globalCompositeOperation = 'destination-in';
      wx.drawImage(mask, 0, 0);
      wx.globalCompositeOperation = 'source-over';

      // Soft unified drop shadow onto face/body underneath (ONLY from lower tips, ZERO top comb bar!)
      if (opts.dropShadow !== false && style !== 'fur') {
        const shBuf = canvas(W, H);
        const sx = shBuf.getContext('2d');
        sx.save();
        sx.translate(-lightDir[0] * 4.5, -lightDir[1] * 4.5);
        sx.drawImage(mask, 0, 0);
        sx.globalCompositeOperation = 'source-in';
        const sg = sx.createLinearGradient(
          spMid.x, spMid.y,
          spMid.x + avgDx * avgLen, spMid.y + avgDy * avgLen,
        );
        sg.addColorStop(0, rgbCss(shCol, 0));
        sg.addColorStop(0.35, rgbCss(shCol, 0.14));
        sg.addColorStop(1, rgbCss(shCol, 0.22));
        sx.fillStyle = sg;
        sx.fillRect(minX - 10, minY - 10, maxX - minX + 20, maxY - minY + 20);
        sx.restore();
        lx.save();
        lx.filter = 'blur(2.2px)';
        lx.drawImage(shBuf, 0, 0);
        lx.restore();
      }

      if (style === 'fur' && !outOpt) {
        // Soft velvety feathering so un-outlined fur melts organically into coats (zero paper-cut sawtooth!)
        lx.save();
        lx.filter = 'blur(1.4px)';
        lx.drawImage(work, 0, 0);
        lx.restore();
      } else {
        lx.drawImage(work, 0, 0);
      }

      // 3. OUTER-ONLY calligraphic silhouette contour with automatic concave `溜まり` V-notch thickening!
      // When `rootMerge` is active, suppress ink along the top root edge facing backward (`dot(p - spine, avgD) < 0.16 * avgLen`)
      // so the hair/fur grows invisibly out of the crown with ZERO seam!
      if (outOpt && traceMaskContours) {
        const loops = traceMaskContours(mask, minX, minY, maxX, maxY, 1);
        const oObj = typeof outOpt === 'string' ? { color: outOpt } : { ...outOpt };
        if (opts.light !== undefined && oObj.light === undefined) oObj.light = opts.light;

        for (const loop of loops) {
          if (!rootMerge) {
            drawCalligraphicInk(lx, loop, { ...oObj, accents: oObj.accents ?? 0.95 }, true);
          } else {
            // Split the closed outer loop into open visible runs BELOW the crown merge band!
            const cutoff = avgLen * Number(opts.inkStart ?? 0.20);
            const vis = loop.map((p) => {
              // Distance along flow direction past nearest spine anchor
              const proj = (p.x - spMid.x) * avgDx + (p.y - spMid.y) * avgDy;
              return proj > cutoff;
            });
            // Find contiguous visible arcs (handling wrap-around cleanly)
            const n = loop.length;
            let firstGap = vis.findIndex((v) => !v);
            if (firstGap === -1) {
              drawCalligraphicInk(lx, loop, { ...oObj, accents: oObj.accents ?? 0.95 }, true);
            } else {
              let run = [];
              const flushRun = () => {
                if (run.length < 4) { run = []; return; }
                const m = run.length;
                const renorm = run.map((p, k) => ({ ...p, t: k / Math.max(1, m - 1) }));
                drawCalligraphicInk(lx, renorm, {
                  ...oObj,
                  accents: oObj.accents ?? 0.95,
                  taperStart: 0.96,
                  taperEnd: 0.96,
                }, false);
                run = [];
              };
              for (let k = 0; k < n; k++) {
                const idx = (firstGap + k) % n;
                if (vis[idx]) run.push(loop[idx]);
                else flushRun();
              }
              flushRun();
            }
          }
        }

        // 4. Delicate wispy flyaways (`おくれ毛`)
        const wCol = typeof outOpt === 'string' ? outOpt : (outOpt.color ?? '#302b47');
        for (let k = 0; k < wisps; k++) {
          const b = blades[Math.floor(trnd() * blades.length)];
          const side = trnd() > 0.5 ? 1 : -1;
          const wLen = b.len * (0.68 + trnd() * 0.44);
          const drift = side * b.w * (0.35 + trnd() * 0.55);
          const p0 = [b.m1[0] + b.px * side * b.w * 0.24, b.m1[1] + b.py * side * b.w * 0.24];
          const p1 = [b.m2[0] + b.px * drift * 0.52, b.m2[1] + b.py * drift * 0.52];
          const p2 = [b.r0[0] + b.dx * wLen * 0.88 + b.px * drift * 0.86, b.r0[1] + b.dy * wLen * 0.88 + b.py * drift * 0.86];
          const p3 = [b.r0[0] + b.dx * wLen + b.px * drift * 1.05, b.r0[1] + b.dy * wLen + b.py * drift * 1.05];
          const ws = sampleOrganic([p0, p1, p2, p3], { closed: false, step: 2.2 });
          drawCalligraphicInk(lx, ws, { color: wCol, width: 0.95, opacity: 0.48, taperStart: 0.95, taperEnd: 0.98 }, false);
        }
      }
    }

    // ---------- expressive living eye / jewel iris (`s.iris`) ----------

    function iris(layer, center, opts = {}) {
      const [cx0, cy0] = Array.isArray(center) ? center.map(Number) : [Number(center.x ?? 0), Number(center.y ?? 0)];
      const rx = Math.max(3, Number(opts.rx ?? opts.size ?? 22));
      const ry = Math.max(3, Number(opts.ry ?? rx * 1.0));
      const tilt = ((Number(opts.tilt ?? 0)) * Math.PI) / 180;
      const facing = Number(opts.facing ?? 1);
      const [lkX, lkY] = Array.isArray(opts.look) ? opts.look.map(Number) : [0, 0];

      const irisRgb = parseColor(opts.color ?? '#736de0');
      const [ih, is, il] = rgbToHsl(irisRgb[0], irisRgb[1], irisRgb[2]);
      const darkRgb = opts.dark ? parseColor(opts.dark) : hslToRgb((ih + 0.03) % 1, clamp(is * 1.05 + 0.08), clamp(il * 0.16, 0.04, 0.16));
      const glowRgb = opts.glow ? parseColor(opts.glow) : hslToRgb((ih + 0.96) % 1, clamp(is * 0.92 + 0.14), clamp(il * 1.35 + 0.18, 0.66, 0.94));
      const scleraRgb = parseColor(opts.sclera ?? '#fcfafe');
      const scleraShadow = parseColor(opts.scleraShadow ?? '#cbc3de');
      const lashRgb = parseColor(opts.lashColor ?? '#1b1626');
      const pupilStyle = String(opts.pupil ?? 'round').toLowerCase();
      const eyeShape = String(opts.shape ?? 'anime').toLowerCase();
      const squash = clamp(Number(opts.squash ?? (eyeShape === 'anime' ? 0.86 : 1.0)), 0.35, 1.3);

      const cx = layer.getContext('2d');
      cx.save();
      cx.translate(cx0, cy0);
      if (tilt) cx.rotate(tilt);

      const isRound = eyeShape === 'round';
      const isAnime = eyeShape === 'anime' || eyeShape === 'calm' || eyeShape === 'sharp';
      const aw = rx * (isRound ? 1.04 : 1.36);
      const ahTop = ry * (isRound ? 1.02 : isAnime ? 0.72 : 0.92) * squash;
      const ahBot = ry * (isRound ? 1.02 : isAnime ? 0.92 : 0.88) * squash;

      const aperturePts = isRound
        ? [
            [-aw, 0], [-aw * 0.71, -ahTop * 0.71], [0, -ahTop], [aw * 0.71, -ahTop * 0.71],
            [aw, 0], [aw * 0.71, ahBot * 0.71], [0, ahBot], [-aw * 0.71, ahBot * 0.71],
          ]
        : isAnime
        ? [
            // Composed pro anime aperture: bold gently-angled straight-ish upper lid, soft open rounded lower contour (`[img-129]`)
            [-aw * 1.02 * facing, -ahTop * 0.42, { sharp: true }],
            [-aw * 0.35 * facing, -ahTop * 0.86],
            [aw * 0.42 * facing, -ahTop * 0.96],
            [aw * 1.06 * facing, -ahTop * 0.38, { sharp: true }],
            [aw * 0.62 * facing, ahBot * 0.86],
            [-aw * 0.25 * facing, ahBot * 0.96],
            [-aw * 0.86 * facing, ahBot * 0.48],
          ]
        : [
            [-aw * facing, ahBot * 0.15, { sharp: true }],
            [-aw * 0.42 * facing, -ahTop * 0.96],
            [aw * 0.38 * facing, -ahTop * 1.04],
            [aw * 1.02 * facing, -ahTop * 0.12, { sharp: true }],
            [aw * 0.42 * facing, ahBot * 0.96],
            [-aw * 0.45 * facing, ahBot * 0.92],
          ];
      const apSamples = sampleOrganic(aperturePts, { closed: true, tension: 0.46, step: 1.5 });

      cx.save();
      traceSamples(cx, apSamples, true);
      cx.fillStyle = rgbCss(isRound ? darkRgb : scleraRgb, 1);
      cx.fill();
      cx.clip();

      // Crisp-soft cel upper sclera shadow (`白目の影`) + warm inner tear-duct (`目頭`) blush
      if (!isRound) {
        cx.fillStyle = rgbCss(scleraShadow, 0.54);
        cx.beginPath();
        cx.moveTo(-aw * 1.25, -ahTop * 1.25);
        cx.lineTo(aw * 1.25, -ahTop * 1.25);
        cx.lineTo(aw * 1.25, -ahTop * 0.16);
        cx.quadraticCurveTo(0, -ahTop * 0.34, -aw * 1.25, -ahTop * 0.12);
        cx.closePath();
        cx.fill();
        // Warm mucocutaneous inner corner (`目頭`)
        cx.fillStyle = 'rgba(232, 138, 136, 0.46)';
        cx.beginPath();
        cx.ellipse(-aw * 0.92 * facing, ahBot * 0.12, Math.max(1.1, aw * 0.18), Math.max(0.9, ahBot * 0.28), 0, 0, Math.PI * 2);
        cx.fill();
      }

      // Iris slightly tucked under upper lash for natural soulful gaze (`[img-129]`)
      const ix = lkX * rx * 0.30;
      const iy = lkY * ry * 0.24 - (isAnime ? ry * 0.06 : 0);
      const irx = rx * Number(opts.irisScale ?? (isRound ? 0.96 : isAnime ? 0.80 : 0.84));
      const iry = ry * Number(opts.irisScale ?? (isRound ? 0.96 : isAnime ? 0.94 : 0.88));

      cx.save();
      if (isAnime) {
        const sq = sampleOrganic([
          [ix - irx * 0.96, iy - iry * 0.45],
          [ix, iy - iry],
          [ix + irx * 0.96, iy - iry * 0.45],
          [ix + irx * 0.94, iy + iry * 0.48],
          [ix + irx * 0.35, iy + iry * 0.96],
          [ix - irx * 0.35, iy + iry * 0.96],
          [ix - irx * 0.94, iy + iry * 0.48],
        ], { closed: true, tension: 0.5, step: 1.5 });
        traceSamples(cx, sq, true);
      } else {
        cx.beginPath();
        cx.ellipse(ix, iy, irx, iry, 0, 0, Math.PI * 2);
      }
      cx.clip();

      // Jewel watercolor iris gradient: rich ink-velvet top melting into luminous glowing lower caustic crescent
      const ig = cx.createLinearGradient(ix, iy - iry, ix, iy + iry);
      ig.addColorStop(0, rgbCss(darkRgb, 1));
      ig.addColorStop(0.34, rgbCss(mixRgb(darkRgb, irisRgb, 0.38), 1));
      ig.addColorStop(0.64, rgbCss(irisRgb, 1));
      ig.addColorStop(0.88, rgbCss(glowRgb, 1));
      ig.addColorStop(1, rgbCss(mixRgb(glowRgb, [255, 255, 255], 0.52), 1));
      cx.fillStyle = ig;
      cx.fillRect(ix - irx - 2, iy - iry - 2, irx * 2 + 4, iry * 2 + 4);

      // Subtle radial jewel striations when eye is medium/large
      if (irx >= 5.5 && pupilStyle !== 'slit') {
        cx.save();
        cx.strokeStyle = rgbCss(mixRgb(glowRgb, [255, 255, 255], 0.35), 0.28);
        cx.lineWidth = Math.max(0.6, irx * 0.055);
        for (let si = 0; si < 10; si++) {
          const ang = (si / 10) * Math.PI * 2 + 0.18;
          cx.beginPath();
          cx.moveTo(ix + Math.cos(ang) * irx * 0.38, iy + Math.sin(ang) * iry * 0.38);
          cx.lineTo(ix + Math.cos(ang) * irx * 0.86, iy + Math.sin(ang) * iry * 0.86);
          cx.stroke();
        }
        cx.restore();
      }

      // Luminous lower caustic crescent (`虹彩の反射光`)
      cx.save();
      cx.globalCompositeOperation = 'screen';
      const cg = cx.createRadialGradient(ix, iy + iry * 0.56, irx * 0.05, ix, iy + iry * 0.46, irx * 0.88);
      cg.addColorStop(0, rgbCss(mixRgb(glowRgb, [255, 255, 255], 0.72), 0.90));
      cg.addColorStop(0.50, rgbCss(glowRgb, 0.42));
      cg.addColorStop(1, rgbCss(glowRgb, 0));
      cx.fillStyle = cg;
      cx.beginPath();
      cx.ellipse(ix, iy + iry * 0.48, irx * 0.84, iry * 0.52, 0, 0, Math.PI * 2);
      cx.fill();
      cx.restore();

      // Deep hooded upper iris vault
      cx.save();
      cx.filter = `blur(${Math.max(0.9, rx * 0.065).toFixed(1)}px)`;
      cx.fillStyle = rgbCss(darkRgb, clamp(Number(opts.upperShadow ?? 0.86), 0, 1));
      cx.beginPath();
      cx.ellipse(ix, iy - iry * 0.54, irx * 1.18, iry * 0.66, 0, 0, Math.PI * 2);
      cx.fill();
      cx.restore();

      // Glowing peripupillary collar + expressive pupil + upper periwinkle atmospheric glaze (`瞳の霞み`)
      const pRx = pupilStyle === 'slit' ? irx * 0.15 : pupilStyle === 'wide' ? irx * 0.44 : irx * 0.33;
      const pRy = pupilStyle === 'slit' ? iry * 0.74 : pupilStyle === 'wide' ? iry * 0.48 : iry * 0.39;
      if (pupilStyle !== 'slit') {
        cx.strokeStyle = rgbCss(mixRgb(glowRgb, [255, 255, 255], 0.45), 0.52);
        cx.lineWidth = Math.max(0.7, irx * 0.08);
        cx.beginPath();
        cx.ellipse(ix, iy - iry * 0.03, pRx * 1.24, pRy * 1.22, 0, 0.15 * Math.PI, 0.85 * Math.PI);
        cx.stroke();
      }
      cx.fillStyle = rgbCss(mixRgb(darkRgb, [10, 8, 22], 0.80), 0.95);
      cx.beginPath();
      cx.ellipse(ix, iy - iry * 0.04, pRx, pRy, 0, 0, Math.PI * 2);
      cx.fill();
      if (isAnime && irx >= 5) {
        const hzCol = mixRgb(irisRgb, [196, 204, 242], 0.62);
        cx.fillStyle = rgbCss(hzCol, 0.34);
        cx.beginPath();
        cx.ellipse(ix, iy - iry * 0.24, pRx * 1.45, pRy * 0.78, 0, 0, Math.PI * 2);
        cx.fill();
      }

      // Crisp dark-tinted limbal rim
      cx.strokeStyle = rgbCss(mixRgb(darkRgb, [18, 20, 38], 0.48), isAnime ? 0.72 : 0.84);
      cx.lineWidth = Math.max(1.0, rx * 0.072);
      cx.stroke();
      cx.restore(); // exit iris clip while still inside eye aperture clip so catchlight can straddle limbus!

      // Primary limbus-straddling catchlight + opposing lower dewdrop + eyelash reflection dot
      if (opts.catchlight !== false) {
        const cl = typeof opts.catchlight === 'object' ? opts.catchlight : {};
        const clSide = cl.side ?? -facing;
        const clx = ix + clSide * irx * 0.52;
        const cly = iy - iry * 0.34;
        const clr = Math.max(1.3, rx * Number(cl.size ?? (isAnime ? 0.175 : 0.19)));
        cx.fillStyle = 'rgba(255, 255, 255, 0.98)';
        cx.beginPath();
        cx.ellipse(clx, cly, clr * 1.18, clr * 0.90, -0.24 * clSide, 0, Math.PI * 2);
        cx.fill();
        cx.fillStyle = 'rgba(255, 252, 245, 0.84)';
        cx.beginPath();
        cx.arc(ix - clSide * irx * 0.38, iy + iry * 0.40, Math.max(0.8, clr * 0.44), 0, Math.PI * 2);
        cx.fill();
        if (isAnime && rx >= 6) {
          cx.fillStyle = 'rgba(255, 232, 236, 0.72)';
          cx.beginPath();
          cx.arc(clx - clSide * clr * 1.05, cly + clr * 1.10, Math.max(0.65, clr * 0.32), 0, Math.PI * 2);
          cx.fill();
        }
      }
      cx.restore(); // exit eye aperture clip

      // Bold sculptural upper lash wedge + clustered outer eyelash spikes + warm center `色トレス` melt!
      if (opts.lash !== false) {
        const lw = Math.max(2.0, Number(opts.lashWidth ?? rx * (isAnime ? 0.30 : 0.24)));
        if (isRound) {
          drawCalligraphicInk(cx, apSamples, {
            color: rgbCss(lashRgb), width: lw * 0.72, opacity: 0.92, lightFade: 0.15, weightVar: 0.25,
          }, true);
        } else if (isAnime) {
          const lashBar = sampleOrganic([
            [-aw * 1.02 * facing, ahTop * 0.02, { sharp: true }],
            [-aw * 0.40 * facing, -ahTop * 1.06],
            [aw * 0.30 * facing, -ahTop * 1.16],
            [aw * 1.14 * facing, -ahTop * 0.20, { sharp: true }],
            [aw * 0.96 * facing, -ahTop * 0.02],
            [aw * 0.28 * facing, -ahTop * 0.94],
            [-aw * 0.40 * facing, -ahTop * 0.88],
          ], { closed: true, tension: 0.48, step: 1.5 });
          cx.save();
          traceSamples(cx, lashBar, true);
          const lg = cx.createLinearGradient(-aw, -ahTop, aw, -ahTop * 0.3);
          const warmLash = mixRgb(lashRgb, [186, 102, 112], 0.48);
          lg.addColorStop(0, rgbCss(lashRgb, 0.92));
          lg.addColorStop(0.5, rgbCss(warmLash, 0.90));
          lg.addColorStop(1, rgbCss(lashRgb, 0.95));
          cx.fillStyle = lg;
          cx.fill();
          // Clustered outer eyelash spikes (`外ハネまつ毛`)
          if (rx >= 5.5) {
            cx.fillStyle = rgbCss(lashRgb, 0.94);
            for (const [u0, dxS, dyS, wS] of [[0.78, 0.24, -0.26, 0.16], [0.96, 0.28, -0.10, 0.14]]) {
              const bx = aw * u0 * facing;
              const by = -ahTop * (u0 < 0.88 ? 0.96 : 0.62);
              cx.beginPath();
              cx.moveTo(bx - aw * wS * facing, by + ahTop * 0.08);
              cx.quadraticCurveTo(bx + aw * dxS * 0.55 * facing, by + ahTop * dyS * 0.4, bx + aw * dxS * facing, by + ahTop * dyS);
              cx.quadraticCurveTo(bx + aw * dxS * 0.35 * facing, by + ahTop * 0.12, bx + aw * wS * 0.4 * facing, by + ahTop * 0.18);
              cx.closePath();
              cx.fill();
            }
          }
          cx.restore();
        } else {
          const upperLash = sampleOrganic([
            [-aw * 1.04 * facing, ahBot * 0.06, { w: 0.25 }],
            [-aw * 0.45 * facing, -ahTop * 0.96, { w: 0.88 }],
            [aw * 0.38 * facing, -ahTop * 1.08, { w: 1.25 }],
            [aw * 1.14 * facing, -ahTop * 0.24, { w: 0.72 }],
            [aw * 1.24 * facing, -ahTop * 0.02, { w: 0.18 }],
          ], { closed: false, tension: 0.45, step: 1.5 });
          drawCalligraphicInk(cx, upperLash, {
            color: rgbCss(lashRgb), width: lw, opacity: 0.96, taperStart: 0.85, taperEnd: 0.95, lightFade: 0, weightVar: 0,
          }, false);
        }
      }

      if (opts.crease !== false) {
        const crOff = ahTop * Number(opts.creaseOffset ?? (isAnime ? 0.55 : 0.36));
        const crease = sampleOrganic([
          [-aw * 0.82 * facing, -ahTop * 0.65 - crOff * 0.75],
          [0, -ahTop * 0.96 - crOff],
          [aw * 0.88 * facing, -ahTop * 0.62 - crOff * 0.65],
        ], { closed: false, step: 2 });
        drawCalligraphicInk(cx, crease, {
          color: rgbCss(lashRgb), width: Math.max(0.85, rx * 0.05), opacity: 0.52, taperStart: 0.95, taperEnd: 0.95, lightFade: 0, weightVar: 0,
        }, false);
      }

      // Ultra-delicate whisper lower lid (open, breathable!)
      if (opts.lowerLid !== false) {
        const lower = sampleOrganic([
          [-aw * 0.52 * facing, ahBot * 0.98],
          [aw * 0.15 * facing, ahBot * 1.06],
          [aw * 0.76 * facing, ahBot * 0.76],
        ], { closed: false, step: 2 });
        drawCalligraphicInk(cx, lower, {
          color: rgbCss(lashRgb), width: Math.max(0.65, rx * 0.038), opacity: 0.42, taperStart: 0.95, taperEnd: 0.95, lightFade: 0, weightVar: 0,
        }, false);
      }

      cx.restore();
    }

    // ---------- TRUE ONE-SIDED HARD-TO-SOFT WATERCOLOR/CEL SHADOW (`s.celShade`) ----------

    function celShade(layer, rawShape, opts = {}) {
      const samples = Array.isArray(rawShape)
        ? sampleOrganic(rawShape, { closed: true, tension: opts.tension ?? 0.5, sharp: opts.sharp, step: 2.2 })
        : polyFromShape(rawShape, opts);
      if (samples.length < 3) return;
      const bounds = boundsOfSamples(samples);
      const [x0, y0, bw, bh] = bounds;
      const shRgb = parseColor(opts.color ?? '#8b82ad');
      const [shH, shS, shL] = rgbToHsl(shRgb[0], shRgb[1], shRgb[2]);
      const toRgb = opts.to ? parseColor(opts.to) : hslToRgb((shH + 0.04) % 1, clamp(shS * 0.85), clamp(shL * 1.18, 0.2, 0.88));
      const rimRgb = opts.sss || opts.rimColor
        ? parseColor(opts.sss ?? opts.rimColor)
        : hslToRgb((shH + 0.92) % 1, clamp(shS * 1.45 + 0.22), clamp(shL * 1.08, 0.35, 0.76));
      const opacity = clamp(Number(opts.opacity ?? 0.58), 0.05, 1);
      const rimStr = clamp(Number(opts.sssStrength ?? opts.edgePool ?? 0.38), 0, 1);
      const softDir = opts.softDir !== undefined ? dirOf(opts.softDir, [0, 1]) : null;
      const blurPx = clamp(Number(opts.soft ?? (softDir ? Math.min(18, Math.max(8, Math.min(bw, bh) * 0.16)) : 0)), 0, 28);
      const blend = BLENDS_IN[opts.blend ?? 'multiply'] ?? 'multiply';

      const sharpBuf = canvas(W, H);
      const bx = sharpBuf.getContext('2d');
      traceSamples(bx, samples, true);
      bx.save();
      bx.clip();

      const gDir = softDir ?? dirOf(opts.dir ?? 'down', [0, 1]);
      const cx0 = x0 + bw * 0.5, cy0 = y0 + bh * 0.5;
      const span = Math.max(12, Math.hypot(bw, bh) * 0.52);
      const g = bx.createLinearGradient(cx0 - gDir[0] * span, cy0 - gDir[1] * span, cx0 + gDir[0] * span, cy0 + gDir[1] * span);
      g.addColorStop(0, rgbCss(shRgb, 1));
      g.addColorStop(0.58, rgbCss(mixRgb(shRgb, toRgb, 0.55), softDir ? 0.72 : 0.92));
      g.addColorStop(1, rgbCss(toRgb, softDir ? 0.04 : 0.72));
      bx.fillStyle = g;
      bx.fillRect(x0 - 4, y0 - 4, bw + 8, bh + 8);

      // Subtle watercolor pigment granulation inside the shadow wash
      const nSh = noise2(seed * 223 + Math.round(x0 + y0));
      const pad = Math.ceil(blurPx) + 4;
      const bx0 = clamp(Math.floor(x0) - pad, 0, W), by0 = clamp(Math.floor(y0) - pad, 0, H);
      const bx1 = clamp(Math.ceil(x0 + bw) + pad, 0, W), by1 = clamp(Math.ceil(y0 + bh) + pad, 0, H);
      const rw = bx1 - bx0, rh = by1 - by0;
      if (rw > 2 && rh > 2) {
        const img = bx.getImageData(bx0, by0, rw, rh);
        const d = img.data;
        for (let py = 0; py < rh; py++) {
          const wy = by0 + py;
          for (let px = 0; px < rw; px++) {
            const k = (py * rw + px) * 4;
            if (d[k + 3] < 4) continue;
            const wx = bx0 + px;
            const m = (fbm(nSh, wx / 26, wy / 26, 1, 2) - 0.5) * 0.24;
            d[k] = clamp(d[k] + m * 34, 0, 255);
            d[k + 1] = clamp(d[k + 1] + m * 22, 0, 255);
            d[k + 2] = clamp(d[k + 2] - m * 16, 0, 255);
          }
        }
        bx.putImageData(img, bx0, by0);
      }

      if (rimStr > 0.04) {
        bx.save();
        bx.strokeStyle = rgbCss(rimRgb, rimStr * 0.65);
        bx.lineWidth = Math.max(2.0, Math.min(7, Math.min(bw, bh) * 0.07));
        bx.filter = 'blur(1.5px)';
        traceSamples(bx, samples, true);
        bx.stroke();
        bx.restore();
      }
      bx.restore();

      // TRUE ONE-SIDED HARD-TO-SOFT BLENDING: crisp sculptural edge on `-softDir`, softly feathered watercolor dissolution on `+softDir`!
      let outC = sharpBuf;
      if (softDir && blurPx > 0.8 && rw > 2 && rh > 2) {
        const softBuf = blurClamped(sharpBuf, blurPx);
        const sImg = sharpBuf.getContext('2d').getImageData(bx0, by0, rw, rh);
        const bImg = softBuf.getContext('2d').getImageData(bx0, by0, rw, rh);
        const sd = sImg.data, bd = bImg.data;
        for (let py = 0; py < rh; py++) {
          const wy = by0 + py;
          for (let px = 0; px < rw; px++) {
            const wx = bx0 + px;
            const proj = ((wx - cx0) * softDir[0] + (wy - cy0) * softDir[1]) / span;
            const f = smooth(-0.25, 0.55, proj);
            const inv = 1 - f;
            const k = (py * rw + px) * 4;
            sd[k] = sd[k] * inv + bd[k] * f;
            sd[k + 1] = sd[k + 1] * inv + bd[k + 1] * f;
            sd[k + 2] = sd[k + 2] * inv + bd[k + 2] * f;
            sd[k + 3] = sd[k + 3] * inv + bd[k + 3] * f;
          }
        }
        sharpBuf.getContext('2d').putImageData(sImg, bx0, by0);
      } else if (blurPx > 0.4) {
        outC = blurClamped(sharpBuf, blurPx);
      }

      const lx = layer.getContext('2d');
      lx.save();
      lx.globalAlpha = opacity;
      lx.globalCompositeOperation = blend;
      lx.drawImage(outC, 0, 0);
      lx.restore();
    }

    // ---------- true painterly hard-soft watercolor / bristle / gouache brush (`s.brush`) ----------

    /**
     * Real directional painterly brushstroke (`s.brush(points, opts)`):
     * - `edge: 'hard-soft'` (default): razor-crisp calligraphic paint edge on one side (`+softSide`) + silky
     *   watercolor feather dissolving smoothly on the opposite side (`-softSide`) — the exact brushstroke physics
     *   of anime watercolor, `厚塗り` hair ribbons, wing plumage washes, and draped cloth shading!
     * - `edge: 'watercolor'`: crisp-soft wash with delicate wet-edge pigment pooling (`水彩境界`).
     * - `edge: 'bristle'` / `'gouache'`: multi-strand tapered flat bristle ridges with subtle warm/cool pigment drift.
     */
    function brush(layer, rawPts, opts = {}) {
      if (!Array.isArray(rawPts) || rawPts.length < 2) return;
      const samples = sampleOrganic(rawPts, { closed: false, step: 2.2 });
      if (samples.length < 3) return;

      const edge = String(opts.edge ?? 'hard-soft');
      const softSide = Number(opts.softSide ?? 1) >= 0 ? 1 : -1;
      const wPair = Array.isArray(opts.width) ? opts.width.map(Number) : [Number(opts.width ?? 22), Number(opts.width ?? 22)];
      const taperStart = clamp(Number(opts.taperStart ?? 0.65), 0, 1);
      const taperEnd = clamp(Number(opts.taperEnd ?? 0.92), 0, 1);
      const cFrom = parseColor(opts.color ?? '#8b99c9');
      const cTo = parseColor(opts.to ?? opts.color ?? '#b8c4e8');
      const opacity = clamp(Number(opts.opacity ?? 0.68), 0.02, 1);
      const blend = BLENDS_IN[opts.blend] ?? 'source-over';
      const bristles = Math.max(0, Math.min(14, Math.round(Number(opts.bristles ?? (edge === 'bristle' || edge === 'gouache' ? 7 : 4)))));
      const pool = clamp(Number(opts.pool ?? (edge === 'watercolor' ? 0.55 : edge === 'hard-soft' ? 0.24 : 0)), 0, 1);
      const hueDrift = clamp(Number(opts.hueDrift ?? 0.35), 0, 1);
      const softness = clamp(Number(opts.softness ?? (edge === 'soft' ? 0.85 : 0.62)), 0.1, 1);

      const nBrush = noise2(seed * 277 + Math.round(samples[0].x * 5 + samples[0].y * 11));
      const m = samples.length;
      const halfW = new Float32Array(m);
      let minX = W, minY = H, maxX = 0, maxY = 0;

      for (let i = 0; i < m; i++) {
        const p = samples[i];
        const t = p.t;
        let w = wPair[0] + (wPair[1] - wPair[0]) * t;
        if (taperStart > 0 && t < 0.34) w *= (1 - taperStart * 0.94) + taperStart * 0.94 * Math.pow(smooth(0, 0.34, t), 1.15);
        if (taperEnd > 0 && t > 0.58) w *= (1 - taperEnd * 0.96) + taperEnd * 0.96 * Math.pow(smooth(1, 0.58, t), 1.15);
        w *= 0.88 + nBrush(p.x * 0.03, p.y * 0.03) * 0.24;
        const hw = Math.max(0.35, w * 0.5);
        halfW[i] = hw;
        if (p.x - hw < minX) minX = p.x - hw;
        if (p.y - hw < minY) minY = p.y - hw;
        if (p.x + hw > maxX) maxX = p.x + hw;
        if (p.y + hw > maxY) maxY = p.y + hw;
      }

      const work = canvas(W, H);
      const wx = work.getContext('2d');
      const fadeStart = opts.fadeStart !== false;
      const fadeTip = opts.fadeTip !== false;

      // Render multi-strip transverse profile: crisp side -> full pigment -> feathered watercolor side!
      const strips = edge === 'gouache' ? 5 : 9;
      for (let sIdx = 0; sIdx < strips; sIdx++) {
        const u0 = -1 + (2 * sIdx) / strips;
        const u1 = -1 + (2 * (sIdx + 1)) / strips;
        const uMid = (u0 + u1) * 0.5;
        // Signed coordinate where +1 is the SOFT dissolving edge and -1 is the CRISP hard edge
        const q = uMid * softSide;
        let stripAlpha = 1;
        if (edge === 'hard-soft' || edge === 'watercolor') {
          if (q < -0.78) stripAlpha = 1.0;
          else if (q < 0.0) stripAlpha = 0.96 - (q + 0.78) * 0.12;
          else stripAlpha = Math.pow(clamp(1 - q, 0, 1), 1.35 + softness * 0.9);
        } else if (edge === 'soft') {
          stripAlpha = Math.pow(clamp(1 - Math.abs(uMid), 0, 1), 1.4);
        } else {
          stripAlpha = 0.92 * (1 - 0.18 * uMid * uMid);
        }
        if (stripAlpha < 0.02) continue;

        // Slight pigment shift across brush width (warm-cool life inside a single brush dab!)
        const shift = (uMid * 16 + (nBrush(sIdx * 3.7, samples[0].x * 0.04) - 0.5) * 18) * hueDrift;
        const sFrom = [clamp(cFrom[0] + shift, 0, 255), clamp(cFrom[1] + shift * 0.4, 0, 255), clamp(cFrom[2] - shift * 0.8, 0, 255)];
        const sTo = [clamp(cTo[0] + shift, 0, 255), clamp(cTo[1] + shift * 0.4, 0, 255), clamp(cTo[2] - shift * 0.8, 0, 255)];
        const sMid = mixRgb(sFrom, sTo, 0.45);

        const p0 = samples[0], pN = samples[m - 1];
        const gr = wx.createLinearGradient(p0.x, p0.y, pN.x, pN.y);
        gr.addColorStop(0, rgbCss(sFrom, stripAlpha * (fadeStart ? 0.0 : 0.95)));
        gr.addColorStop(0.28, rgbCss(sFrom, stripAlpha));
        gr.addColorStop(0.70, rgbCss(sMid, stripAlpha * 0.90));
        gr.addColorStop(1, rgbCss(sTo, stripAlpha * (fadeTip ? 0.0 : 0.92)));
        wx.fillStyle = gr;

        wx.beginPath();
        for (let i = 0; i < m; i++) {
          const p = samples[i];
          const px = p.x + p.nx * halfW[i] * u0;
          const py = p.y + p.ny * halfW[i] * u0;
          if (i === 0) wx.moveTo(px, py); else wx.lineTo(px, py);
        }
        for (let i = m - 1; i >= 0; i--) {
          const p = samples[i];
          wx.lineTo(p.x + p.nx * halfW[i] * u1, p.y + p.ny * halfW[i] * u1);
        }
        wx.closePath();
        wx.fill();
      }

      // Fine longitudinal bristle hairs running cleanly inside the brushstroke (adds true mid-frequency painter texture!)
      if (bristles > 0) {
        wx.save();
        wx.lineCap = 'round';
        for (let b = 0; b < bristles; b++) {
          const u = -0.82 + (b + 0.5) / bristles * 1.48;
          const q = u * softSide;
          if ((edge === 'hard-soft' || edge === 'watercolor') && q > 0.55) continue;
          const bright = (b % 2 === 0);
          const tone = bright ? mixRgb(cFrom, [255, 255, 255], 0.34) : mixRgb(cFrom, [20, 18, 35], 0.28);
          wx.strokeStyle = rgbCss(tone, bright ? 0.22 : 0.18);
          wx.lineWidth = Math.max(0.8, (wPair[0] + wPair[1]) * 0.04);
          wx.beginPath();
          for (let i = 0; i < m; i++) {
            const p = samples[i];
            const wob = (nBrush(p.x * 0.05 + b * 7, p.y * 0.05) - 0.5) * 0.14;
            const px = p.x + p.nx * halfW[i] * (u + wob);
            const py = p.y + p.ny * halfW[i] * (u + wob);
            if (i === 0) wx.moveTo(px, py); else wx.lineTo(px, py);
          }
          wx.stroke();
        }
        wx.restore();
      }

      // Optional crisp watercolor pigment border (`水彩境界`) along the hard edge (`-softSide`)
      if (pool > 0.05) {
        const edgePts = samples.map((p, i) => ({
          ...p,
          x: p.x - p.nx * softSide * halfW[i] * 0.92,
          y: p.y - p.ny * softSide * halfW[i] * 0.92,
        }));
        const poolCol = [
          clamp(cFrom[0] * 0.72, 0, 255),
          clamp(cFrom[1] * 0.70, 0, 255),
          clamp(cFrom[2] * 0.78, 0, 255),
        ];
        drawCalligraphicInk(wx, edgePts, {
          color: rgbCss(poolCol, 1),
          width: Math.max(1.0, (wPair[0] + wPair[1]) * 0.055),
          opacity: pool * 0.42,
          taperStart: 0.7, taperEnd: 0.9, tooth: 0.4, sketch: 0, colorTrace: 0,
        }, false);
      }

      // Gently smooth ONLY the soft half slightly so hard edge stays laser-crisp while soft side melts like real wet paint!
      const lx = layer.getContext('2d');
      lx.save();
      lx.globalAlpha = opacity;
      lx.globalCompositeOperation = blend;
      if (edge === 'soft') {
        lx.filter = `blur(${Math.max(2, (wPair[0] + wPair[1]) * 0.12).toFixed(1)}px)`;
      }
      lx.drawImage(work, 0, 0);
      lx.restore();
    }

    // ---------- general drapery & clothing tension fold sculptor (`s.fold`) ----------

    /**
     * Paint natural fabric/drapery tension folds radiating from an anchor point (collar seam, shoulder, elbow, waist)
     * or along explicit fold paths: pairs crisp-to-soft watercolor shadow planes + lit ridge highlights + broken crease ink.
     */
    function fold(layer, anchor, targets, opts = {}) {
      if (!Array.isArray(targets) || !targets.length) return;
      const shCol = opts.shadow ?? opts.color ?? '#7e84b0';
      const shTo = opts.to ?? shCol;
      const hiCol = opts.highlight ?? null;
      const inkOpt = opts.ink ?? opts.outline ?? null;
      const baseW = Number(opts.width ?? 18);
      const softSide = Number(opts.softSide ?? 1) >= 0 ? 1 : -1;
      const opacity = clamp(Number(opts.opacity ?? 0.56), 0.05, 1);

      for (let i = 0; i < targets.length; i++) {
        const tgt = targets[i];
        let pts;
        if (Array.isArray(tgt) && Array.isArray(tgt[0])) {
          pts = tgt;
        } else if (Array.isArray(anchor) && Array.isArray(tgt) && tgt.length >= 2) {
          const mx = (anchor[0] + tgt[0]) * 0.5 + (tgt[1] - anchor[1]) * 0.06 * (i % 2 === 0 ? 1 : -1);
          const my = (anchor[1] + tgt[1]) * 0.5 - (tgt[0] - anchor[0]) * 0.06 * (i % 2 === 0 ? 1 : -1);
          pts = [anchor, [mx, my], tgt];
        } else continue;

        // Hard-soft watercolor fold shadow tucked cleanly along the crease
        brush(layer, pts, {
          width: [baseW * 0.65, baseW * 1.15],
          color: shCol,
          to: shTo,
          edge: opts.edge ?? 'hard-soft',
          softSide,
          pool: opts.pool ?? 0.3,
          opacity,
          blend: opts.blend ?? 'multiply',
          fadeTip: true,
        });

        // Optional paired lit fabric ridge highlight right beside the shadow crease
        if (hiCol) {
          const sp = sampleOrganic(pts, { closed: false, step: 4 });
          const hiPts = sp.map((p) => [p.x - p.nx * softSide * baseW * 0.36, p.y - p.ny * softSide * baseW * 0.36]);
          brush(layer, hiPts, {
            width: [baseW * 0.35, baseW * 0.55],
            color: hiCol,
            edge: 'hard-soft',
            softSide: -softSide,
            opacity: opacity * 0.55,
            fadeTip: true,
          });
        }

        // Optional delicate broken tapered crease ink (NEVER rigid edge-to-edge ruler bars — leaves breathing room at both ends!)
        if (inkOpt) {
          const iObj = typeof inkOpt === 'string' ? { color: inkOpt } : inkOpt === true ? {} : { ...inkOpt };
          const sp = sampleOrganic(pts, { closed: false, step: 2.4 });
          const gs = clamp(Number(iObj.gapStart ?? opts.gapStart ?? 0.08), 0, 0.4);
          const ge = clamp(Number(iObj.gapEnd ?? opts.gapEnd ?? 0.14), 0, 0.45);
          const startN = Math.min(sp.length - 3, Math.floor(sp.length * gs));
          const endN = Math.max(startN + 3, Math.floor(sp.length * (1 - ge)));
          const sub = sp.slice(startN, endN).map((p, idx) => ({ ...p, t: idx / Math.max(1, endN - startN - 1) }));
          drawCalligraphicInk(layer.getContext('2d'), sub, {
            role: iObj.role ?? 'inner',
            color: iObj.color ?? '#342e47',
            width: iObj.width ?? 1.8,
            opacity: iObj.opacity ?? 0.76,
            taperStart: iObj.taperStart ?? 0.72,
            taperEnd: iObj.taperEnd ?? 0.96,
            sketch: iObj.sketch ?? 0.22,
            colorTrace: iObj.colorTrace ?? 0.70,
          }, false);
        }
      }
    }

    // ---------- Multi-Tier Scalloped Radial Plumage / Petals / Fronds Sculptor (`s.fan`) ----------

    /**
     * Sculpt overlapping tiers of soft rounded-tip scalloped feathers, petals, palm fronds, or pleated fan blades
     * radiating smoothly along a curved `spine` (or from `origin`):
     * - Outer flight-feather tier can softly dissolve at far tips (`lostTips`) like painterly watercolor wings (`[img-149]`)
     * - Each tier receives unified hard-to-soft watercolor shadow casting onto the layer below + delicate broken `whisper` scallop ink!
     */
    function fan(layer, spineOrOrigin, opts = {}) {
      const tiers = Array.isArray(opts.tiers) && opts.tiers.length
        ? opts.tiers
        : [{ count: 7, length: 145, width: 38, angleStart: 135, angleEnd: 215, color: opts.color ?? '#f5f7ff', shadow: opts.shadow ?? '#b6bce8' }];
      const isSpine = Array.isArray(spineOrOrigin) && Array.isArray(spineOrOrigin[0]);
      const spine = isSpine ? sampleOrganic(spineOrOrigin, { closed: false, step: 3 }) : null;
      const origin = !isSpine && Array.isArray(spineOrOrigin) ? spineOrOrigin.map(Number) : [W * 0.5, H * 0.5];
      const seedStr = String(opts.seed ?? 'fan');
      let sh = 2166136261 >>> 0;
      for (let i = 0; i < seedStr.length; i++) sh = Math.imul(sh ^ seedStr.charCodeAt(i), 16777619) >>> 0;
      const rnd = rng((seed ^ sh) >>> 0);
      const lx = layer.getContext('2d');

      /** Build one plump rounded-tip feather/petal polygon (`roundness` 0.35..0.95 controls scalloped U-tip vs sleek taper). */
      const petalPoly = (root, dirDeg, len, wid, bend = 0, roundness = 0.78) => {
        const rad = (dirDeg * Math.PI) / 180;
        const ux = Math.cos(rad), uy = Math.sin(rad);
        const nx = -uy, ny = ux;
        const steps = 14;
        const left = [], right = [];
        for (let k = 0; k <= steps; k++) {
          const t = k / steps;
          const bOff = Math.sin(t * Math.PI) * bend * len * 0.22;
          const cx = root[0] + ux * (len * t) + nx * bOff;
          const cy = root[1] + uy * (len * t) + ny * bOff;
          // Smooth plump teardrop/scallop envelope: narrow root, full mid-body, soft U-rounded tip!
          let hw;
          if (t < 0.16) hw = wid * (0.28 + 0.55 * (t / 0.16));
          else if (t < 0.72) hw = wid * (0.83 + 0.17 * Math.sin(((t - 0.16) / 0.56) * Math.PI));
          else {
            const u = (t - 0.72) / 0.28;
            hw = wid * 0.83 * Math.pow(Math.max(0, 1 - u * u), 0.42 + (1 - roundness) * 0.55);
          }
          hw = Math.max(0.5, hw * 0.5);
          left.push([cx + nx * hw, cy + ny * hw]);
          right.push([cx - nx * hw, cy - ny * hw]);
        }
        right.reverse();
        return [...left, ...right];
      };

      // Render tiers back-to-front (first tier = deepest/longest primaries; later tiers = overlapping coverts on top!)
      for (let ti = 0; ti < tiers.length; ti++) {
        const tr = tiers[ti];
        const count = Math.max(2, Math.round(Number(tr.count ?? 7)));
        const baseLen = Number(tr.length ?? 140);
        const baseW = Number(tr.width ?? baseLen * 0.28);
        const a0 = Number(tr.angleStart ?? 125);
        const a1 = Number(tr.angleEnd ?? 215);
        const bend = Number(tr.bend ?? 0.22);
        const roundness = clamp(Number(tr.roundness ?? 0.78), 0.2, 0.96);
        const lostTips = clamp(Number(tr.lostTips ?? (ti === 0 ? 0.55 : 0.12)), 0, 1);
        const colBase = parseColor(tr.color ?? opts.color ?? '#f4f6ff');
        const colTip = parseColor(tr.tipColor ?? tr.to ?? rgbCss(mixRgb(colBase, [224, 232, 255], 0.35)));
        const colSh = parseColor(tr.shadow ?? opts.shadow ?? '#a4b0e0');
        const colRim = tr.rim ? parseColor(tr.rim) : mixRgb(colBase, [255, 255, 255], 0.72);
        const inkCol = tr.ink ?? opts.ink ?? '#5e6288';
        const inkW = Number(tr.inkWidth ?? (ti === 0 ? 1.1 : 1.35));

        const tierBuf = canvas(W, H);
        const tx = tierBuf.getContext('2d');
        const tierMask = canvas(W, H);
        const tmx = tierMask.getContext('2d');
        tmx.fillStyle = '#000';

        // Optional soft watercolor shadow cast by this tier onto the lower tier underneath!
        const shOffset = tr.castOffset ?? [0, 8 + ti * 2];
        const blades = [];
        for (let i = 0; i < count; i++) {
          const u = count === 1 ? 0.5 : i / (count - 1);
          const root = spine
            ? (() => {
              const s0 = Number(tr.spineStart ?? 0), s1 = Number(tr.spineEnd ?? 1);
              const su = clamp(s0 + (s1 - s0) * u, 0, 1);
              const idx = Math.min(spine.length - 1, Math.round(su * (spine.length - 1)));
              const p = spine[idx];
              const off = Number(tr.rootOffset ?? 0);
              return [p.x + p.nx * off, p.y + p.ny * off];
            })()
            : [origin[0] + Number(tr.offsetX ?? 0), origin[1] + Number(tr.offsetY ?? 0)];
          // Graceful fan arch: middle feathers longest, outer edges taper gently
          const arch = tr.profile === 'taper' ? (1 - u * 0.42) : (0.76 + 0.28 * Math.sin(u * Math.PI));
          const len = baseLen * arch * (0.95 + (rnd() - 0.5) * 0.10);
          const wid = baseW * (0.86 + 0.22 * Math.sin(u * Math.PI)) * (0.94 + (rnd() - 0.5) * 0.12);
          const ang = a0 + (a1 - a0) * u + (rnd() - 0.5) * 2.5;
          const poly = petalPoly(root, ang, len, wid, bend * (0.7 + 0.5 * u), roundness);
          const rad = (ang * Math.PI) / 180;
          const tipPt = [root[0] + Math.cos(rad) * len, root[1] + Math.sin(rad) * len];
          blades.push({ root, tipPt, ang, len, wid, poly, u });
        }

        // Paint each overlapping rounded blade with rich painterly gradient + crisp-to-soft watercolor shadow on overlap side!
        for (let i = 0; i < blades.length; i++) {
          const b = blades[i];
          const sp = sampleOrganic(b.poly, { closed: true, tension: 0.48, step: 2.5 });
          traceSamples(tmx, sp, true);
          tmx.fill();

          tx.save();
          traceSamples(tx, sp, true);
          tx.clip();

          // Lengthwise base-to-tip luminous watercolor gradient
          const g = tx.createLinearGradient(b.root[0], b.root[1], b.tipPt[0], b.tipPt[1]);
          g.addColorStop(0, rgbCss(mixRgb(colBase, colSh, 0.14), 1));
          g.addColorStop(0.55, rgbCss(colBase, 1));
          g.addColorStop(1, rgbCss(colTip, 1));
          tx.fillStyle = g;
          tx.fillRect(0, 0, W, H);

          // One-sided hard-soft watercolor shadow along the tucked overlap edge + inner base depth
          const rad = (b.ang * Math.PI) / 180;
          const nx = -Math.sin(rad), ny = Math.cos(rad);
          const sg = tx.createLinearGradient(
            b.root[0] - nx * b.wid * 0.55, b.root[1] - ny * b.wid * 0.55,
            b.root[0] + nx * b.wid * 0.55, b.root[1] + ny * b.wid * 0.55
          );
          sg.addColorStop(0, rgbCss(colSh, 0.58));
          sg.addColorStop(0.45, rgbCss(colSh, 0.18));
          sg.addColorStop(0.75, rgbCss(colRim, 0.0));
          sg.addColorStop(1, rgbCss(colRim, 0.34));
          tx.fillStyle = sg;
          tx.fillRect(0, 0, W, H);

          // Subtle central quill rib highlight
          tx.strokeStyle = rgbCss(colRim, 0.42);
          tx.lineWidth = Math.max(0.8, b.wid * 0.045);
          tx.beginPath();
          tx.moveTo(b.root[0], b.root[1]);
          tx.lineTo(b.root[0] + (b.tipPt[0] - b.root[0]) * 0.72, b.root[1] + (b.tipPt[1] - b.root[1]) * 0.72);
          tx.stroke();
          tx.restore();

          // Delicate broken `whisper` scallop ink along the rounded lower belly of the feather (dissolving cleanly near lost tips!)
          if (inkCol !== false && inkW > 0.1) {
            const keepFrac = 1 - lostTips * 0.55;
            if (keepFrac > 0.25) {
              const half = Math.floor(sp.length * 0.5);
              const tipArc = sp.slice(Math.floor(half * 0.52), Math.min(sp.length - 1, Math.floor(half * 1.48)));
              if (tipArc.length >= 4) {
                const sub = tipArc.map((p, idx) => ({ ...p, t: idx / (tipArc.length - 1) }));
                drawCalligraphicInk(tx, sub, {
                  role: 'whisper',
                  color: inkCol,
                  width: inkW * 1.6,
                  opacity: clamp(0.76 * (1 - lostTips * 0.55), 0.18, 0.85),
                  taperStart: 0.92,
                  taperEnd: 0.92,
                  lightFade: 0.45,
                  colorTrace: 0.82,
                  sketch: 0.16,
                }, false);
              }
            }
          }
        }

        // Optional soft watercolor tip dissolution (`lostTips`) so outer flight feathers melt poetically into light/air!
        if (lostTips > 0.15) {
          tx.save();
          tx.globalCompositeOperation = 'destination-out';
          for (const b of blades) {
            const rad = Math.max(12, b.len * (0.28 + lostTips * 0.28));
            const dg = tx.createRadialGradient(b.tipPt[0], b.tipPt[1], 0, b.tipPt[0], b.tipPt[1], rad);
            dg.addColorStop(0, `rgba(0,0,0,${(lostTips * 0.72).toFixed(2)})`);
            dg.addColorStop(0.55, `rgba(0,0,0,${(lostTips * 0.24).toFixed(2)})`);
            dg.addColorStop(1, 'rgba(0,0,0,0)');
            tx.fillStyle = dg;
            tx.beginPath(); tx.arc(b.tipPt[0], b.tipPt[1], rad, 0, Math.PI * 2); tx.fill();
          }
          tx.restore();
        }

        // Cast soft tinted watercolor shadow of this tier onto the lower tier underneath!
        if (ti > 0 || opts.dropShadow) {
          const shBuf = canvas(W, H);
          const sx = shBuf.getContext('2d');
          sx.save();
          sx.translate(shOffset[0], shOffset[1]);
          sx.drawImage(tierMask, 0, 0);
          sx.globalCompositeOperation = 'source-in';
          sx.fillStyle = rgbCss(colSh, 0.34);
          sx.fillRect(0, 0, W, H);
          sx.restore();
          lx.save();
          lx.filter = 'blur(4.5px)';
          lx.drawImage(shBuf, 0, 0);
          lx.restore();
        }

        // Composite finished painterly tier cleanly onto layer
        lx.save();
        lx.globalAlpha = clamp(Number(tr.opacity ?? opts.opacity ?? 1), 0.05, 1);
        lx.drawImage(tierBuf, 0, 0);
        lx.restore();

        // Optional leading-edge silhouette contour along the top-most covert tier (opt-in so overlapping coverts form organic edge!)
        if (ti === tiers.length - 1 && opts.leadingEdge === true && spine && spine.length >= 3) {
          drawCalligraphicInk(lx, spine, {
            role: 'hair',
            color: inkCol || '#585c84',
            width: Math.max(1.2, inkW * 1.35),
            opacity: 0.72,
            taperStart: 0.55,
            taperEnd: 0.92,
            colorTrace: 0.78,
            lightFade: 0.45,
          }, false);
        }
      }
    }

    return { tufts, iris, celShade, brush, fold, fan };
  }
