// Favilla paint engine — anime head, hair translucency (`前髪肌透け`), jewel eyes & articulated hand solver.
// Split from `figure.js` so head/hair/hand anatomy and full-body figure/garment drapery stay clean & modular.

  function createHeads(env = {}) {
    const W = Number(env.W ?? 1200);
    const H = Number(env.H ?? 800);
    const rad = (deg) => (Number(deg) * Math.PI) / 180;

    const roundClosed = (pts, passes = 2) => smoothClosedPts(pts, 0.5, passes);
    const roundOpen = (pts, passes = 2) => smoothOpenPts(pts, 0.5, passes);

    function normAngle(val, defDeg, normScaleDeg, maxDeg) {
      if (val === undefined || val === null) return defDeg;
      const n = Number(val);
      if (!Number.isFinite(n)) return defDeg;
      const deg = Math.abs(n) <= 1.25 && Math.abs(n) > 0 && normScaleDeg ? n * normScaleDeg : n;
      return clamp(deg, -maxDeg, maxDeg);
    }

    function resolveLightDir(light, refPt, fallbackDeg = -55) {
      if (Array.isArray(light) && light.length >= 2) {
        const dx = Number(light[0]) - refPt[0];
        const dy = Number(light[1]) - refPt[1];
        const dl = Math.hypot(dx, dy) || 1;
        return [dx / dl, dy / dl];
      }
      const a = rad(Number.isFinite(Number(light)) ? Number(light) : fallbackDeg);
      return [Math.cos(a), Math.sin(a)];
    }

    /** Build a graceful S-curved or sickle-curved tapering hair/fabric lock polygon along a 3- or 4-point spine. */
    function sickleLockPoly(spinePts, wRoot, wMid, wTip = 0.3, steps = 10) {
      const spine = roundOpen(spinePts, 2);
      const n = spine.length;
      if (n < 2) return [];
      const left = [], right = [];
      for (let i = 0; i < n; i++) {
        const t = i / (n - 1);
        const pPrev = spine[Math.max(0, i - 1)];
        const pNext = spine[Math.min(n - 1, i + 1)];
        const tx = pNext[0] - pPrev[0], ty = pNext[1] - pPrev[1];
        const tl = Math.hypot(tx, ty) || 1;
        const nx = -ty / tl, ny = tx / tl;
        // Fuller upper-mid belly tapering smoothly into a razor-delicate calligraphic tip
        const belly = t < 0.42
          ? wRoot + (wMid - wRoot) * (t / 0.42)
          : wMid * Math.pow(1 - (t - 0.42) / 0.58, 1.32) + wTip * ((t - 0.42) / 0.58);
        const hw = Math.max(0.15, belly * 0.5);
        left.push([spine[i][0] + nx * hw, spine[i][1] + ny * hw]);
        right.push([spine[i][0] - nx * hw, spine[i][1] - ny * hw]);
      }
      return [...left, spine[n - 1], ...right.reverse()];
    }

    function solveArm2(root, target, L1, L2, bendSign = 1) {
      const { mid, end } = solveTwoBone2D(root, target, L1, L2, bendSign, Math.abs(L1-L2)*1.04+0.5, (L1+L2)*0.992);
      return { joint: mid, end: Math.hypot(target[0]-root[0], target[1]-root[1]) <= (L1+L2)*0.992 ? target.slice(0, 2) : end };
    }

    function hand(s, opts = {}) {
      const at = Array.isArray(opts.at ?? opts.wrist) ? (opts.at ?? opts.wrist).map(Number) : [W * 0.5, H * 0.5];
      const sz = Math.max(8, Number(opts.size ?? 26));
      const ang = rad(Number(opts.angle ?? 75));
      const rawSide = opts.side ?? opts.flip ?? 1;
      const side = /^l/i.test(rawSide) ? -1 : /^r/i.test(rawSide) ? 1 : Number(rawSide) >= 0 ? 1 : -1;
      const pose = String(opts.pose ?? 'relaxed').toLowerCase();
      const gloveCfg = opts.glove ? (typeof opts.glove === 'string' ? { color: opts.glove } : (opts.glove === true ? { color: '#3b3332' } : opts.glove)) : null;
      const skin = gloveCfg ? (gloveCfg.color ?? '#3b3332') : (opts.color ?? opts.skin ?? '#fde9df');
      const shadow = gloveCfg ? (gloveCfg.shadow ?? s.mix(skin, '#18141e', 0.44)) : (opts.shadow ?? s.mix(skin, '#d8968a', 0.44));
      const blush = gloveCfg ? s.mix(skin, '#ffffff', 0.14) : s.mix(skin, '#f2827a', 0.40);
      const inkCol = opts.ink ?? s.mix(shadow, '#4a2c2a', 0.58);
      const ux = Math.cos(ang), uy = Math.sin(ang);
      const px = -uy * side, py = ux * side;
      const P = (f, lat) => [at[0] + ux * f * sz + px * lat * sz, at[1] + uy * f * sz + py * lat * sz];

      if (['grip', 'hold', 'fist', 'fret'].includes(pose)) {
        const reach = pose === 'fret' ? [0.91, 0.84, 0.74, 0.61] : [0.74, 0.70, 0.64, 0.54];
        const ridge = [], tips = [];
        for (let i = 0; i < 4; i++) {
          const lat = -0.27 + i * 0.152, f = reach[i];
          ridge.push(P(f - 0.14, lat), P(f, lat + 0.016), P(f + 0.025, lat + 0.086), P(f - 0.07, lat + 0.14));
          tips.push(P(f, lat + 0.07));
        }
        const dorsal = roundClosed([P(-0.14, -0.17), P(0.18, -0.29), ...ridge, P(0.22, 0.32), P(-0.14, 0.17)], 1);
        s.sculpt({ parts: [{ points: dorsal }], color: skin, shadow, sss: blush,
          ink: { color: inkCol, width: Math.max(0.6, sz * 0.028), role: 'skin' } }, (l) => {
          l.fill(dorsal, { color: skin, to: s.mix(skin, blush, 0.24) });
          for (let i = 0; i < 4; i++) {
            const f = reach[i], lat = -0.27 + i * 0.152;
            l.fill([P(f - 0.20, lat + 0.02), P(f, lat + 0.015), P(f + 0.02, lat + 0.10), P(f - 0.06, lat + 0.14)], { color: shadow, opacity: 0.75 });
            if (i < 3) l.stroke([P(f - 0.045, lat + 0.14), P(f - 0.17, lat + 0.12), P(f - 0.32, lat + 0.14)], { color: inkCol, width: Math.max(0.55, sz * 0.023), opacity: 0.72 });
          }
        });
        const opposed = pose === 'fret' ? P(0.45, -0.38) : P(0.56, -0.005);
        const crease = [P(0.09, -0.12), P(0.31, -0.09), opposed];
        const thumbPoly = roundClosed([P(-0.015, -0.20), P(0.20, -0.41), P(0.38, -0.40), opposed, P(0.35, -0.07), crease[0]], 1);
        s.fill(thumbPoly, { color: skin, to: shadow, crisp: true });
        s.stroke([P(0.07, -0.24), P(0.22, -0.38), P(0.36, -0.37)], { color: blush, width: sz * 0.035 });
        s.stroke(roundOpen(crease, 1), { color: inkCol, width: Math.max(0.65, sz * 0.025), opacity: 0.83 });
        const grip = P(0.44, 0.02);
        return { wrist: at, grip, palm: grip, tip: tips[0], tips, box: [at[0] - sz, at[1] - sz, sz * 2, sz * 2] };
      }
      // Open / graceful / card-holding anime hand (`添え手・開き手`, [img-130]): slender tapered fingers + delicate web creases
      const palm = roundClosed([
        P(-0.08, -0.22), P(0.46, -0.29), P(0.55, 0.0), P(0.46, 0.28), P(-0.06, 0.21),
      ], 1.8);
      const parts = [{ points: palm }];
      const tipJoints = [];
      const webCreases = [];
      const pinched = ['strum', 'pick', 'pinch'].includes(pose);
      const spread = pose === 'spread' || pose === 'reach' ? 1.28 : (pose === 'point' ? 0.84 : 0.92);
      const lens = [0.96, 1.08, 1.01, 0.82];
      for (let k = 0; k < 4; k++) {
        const lat0 = -0.21 + k * 0.145;
        const lat1 = lat0 * spread + (pose === 'graceful' ? (k - 1.2) * 0.055 : 0);
        const curlK = pose === 'point' && k > 0 ? 0.52 : 1.0;
        const basePt = P(0.36, lat0);
        const mid = pinched ? P(k ? 0.76 - k * 0.032 : 0.68, lat0 + (k ? k * 0.045 : -0.015)) : P(0.50 + lens[k] * 0.28 * curlK, (lat0 + lat1) * 0.5);
        const tip = pinched ? (k ? P(1.14 - k * 0.11, lat0 + k * 0.085) : P(0.55, -0.12)) : P(0.48 + lens[k] * 0.58 * curlK, lat1 + (curlK < 0.8 ? 0.10 : 0.02));
        parts.push({ tube: [[basePt[0], basePt[1], sz * 0.080], [mid[0], mid[1], sz * 0.064], [tip[0], tip[1], sz * 0.042]] });
        tipJoints.push(tip);
        if (k < 3) webCreases.push([P(0.40, lat0 + 0.072), P(0.53, (lat0 + lat1) * 0.5 + 0.072)]);
      }
      const th0 = P(0.12, -0.20), th1 = P(0.38, -0.40), th2 = pinched ? P(0.55, -0.12) : P(0.62, -0.44);
      parts.push({ tube: [[th0[0], th0[1], sz * 0.094], [th1[0], th1[1], sz * 0.074], [th2[0], th2[1], sz * 0.050]] });

      s.sculpt({
        parts,
        light: opts.light ?? -55,
        shadow,
        sss: blush,
        waterEdge: 0.22,
        ink: { color: inkCol, width: Math.max(0.72, sz * 0.034), role: 'skin', colorTrace: 0.80 },
      }, (l) => {
        l.fill([[at[0] - sz * 1.6, at[1] - sz * 1.6], [at[0] + sz * 1.6, at[1] - sz * 1.6], [at[0] + sz * 1.6, at[1] + sz * 1.6], [at[0] - sz * 1.6, at[1] + sz * 1.6]], {
          color: skin, to: s.mix(skin, blush, 0.18), angle: (ang * 180) / Math.PI,
        });
        for (const tp of tipJoints) {
          l.fill({ ellipse: [tp[0], tp[1], sz * 0.068, sz * 0.056, ang] }, { color: blush, opacity: 0.34, softEdge: 1.1, crisp: true });
        }
        if (sz >= 14) {
          for (const wc of webCreases) {
            l.stroke(wc, { width: Math.max(0.6, sz * 0.022), color: s.mix(shadow, inkCol, 0.5), opacity: 0.50, taper: [0.3, 0.9, 0.15] });
          }
        }
      });

      const gripCenter = pinched ? th2 : P(0.42, 0.02);
      return { wrist: at, palm: gripCenter, grip: gripCenter, tip: (pinched ? tipJoints[0] : tipJoints[1]) ?? gripCenter, tips: tipJoints, box: [at[0] - sz, at[1] - sz, sz * 2, sz * 2] };
    }
    /**
     * Pro Anime Cranial, Hair-Translucency (`前髪肌透け`) & Jewel-Eye Head Solver (`s.head(opts)`):
     * Delivers continuous 3/4 ogee cheek-to-chin curve, broken warm `色トレス` sunlit contour, coral subsurface terminator,
     * multi-layer jewel eyes + `二重` lid, hierarchical primary/secondary/`遊び毛` sickle bangs with forehead skin bleed,
     * S-curved tapered sidelocks/backHair, cool-lavender `2影` + `水彩境界`, and chin-sealed hood cowl.
     */
    function headFrame(opts = {}) {
      const headH = Math.max(12, Number(opts.height ?? (opts.radius ? Number(opts.radius) * 2.16 : (opts.size ?? 140))));
      const R = headH * 0.44;
      const yawDeg = opts._rigDegrees ? clamp(Number(opts.yaw ?? 18), -75, 75) : normAngle(opts.yaw, 18, 62, 72);
      const pitchDeg = normAngle(opts.pitch, -3, 45, 38);
      const tiltDeg = normAngle(opts.tilt ?? opts.roll, 0, 45, 35);
      const yaw = rad(yawDeg);
      const pitch = rad(pitchDeg);
      const tilt = rad(tiltDeg);

      const age = String(opts.age ?? opts.build ?? 'youth').toLowerCase();
      const isChild = age === 'child' || age === 'kid';
      const isAdult = age === 'adult' || age === 'heroic' || age === 'mature';
      const chinY = isChild ? 0.90 : isAdult ? 1.07 : 0.98;
      const eyeY = isChild ? 0.14 : isAdult ? 0.03 : 0.08;
      const eyeSep = isChild ? 0.40 : 0.38;
      const noseY = isChild ? 0.43 : isAdult ? 0.47 : 0.45;
      const mouthY = isChild ? 0.65 : isAdult ? 0.71 : 0.68;

      const projLocal = (lx, ly, lz) => {
        const x1 = lx * Math.cos(yaw) + lz * Math.sin(yaw);
        const z1 = -lx * Math.sin(yaw) + lz * Math.cos(yaw);
        const y2 = ly * Math.cos(pitch) - z1 * Math.sin(pitch);
        const z2 = ly * Math.sin(pitch) + z1 * Math.cos(pitch);
        const x3 = x1 * Math.cos(tilt) - y2 * Math.sin(tilt);
        const y3 = x1 * Math.sin(tilt) + y2 * Math.cos(tilt);
        return { x: x3 * R, y: y3 * R, z: z2 };
      };

      const neckAnchor = Array.isArray(opts.neckAt) ? opts.neckAt : (Array.isArray(opts.neck) ? opts.neck : null);
      let cx, cy;
      if (neckAnchor) {
        const nLocal = projLocal(yawDeg >= 0 ? -0.15 : 0.15, chinY + (isChild ? 0.30 : isAdult ? 0.44 : 0.36), -0.20);
        cx = Number(neckAnchor[0]) - nLocal.x;
        cy = Number(neckAnchor[1]) - nLocal.y;
      } else if (Array.isArray(opts.chin)) {
        const cLocal = projLocal(0, chinY, 0.90);
        cx = Number(opts.chin[0]) - cLocal.x;
        cy = Number(opts.chin[1]) - cLocal.y;
      } else {
        const at = Array.isArray(opts.at ?? opts.center) ? (opts.at ?? opts.center).map(Number) : [W * 0.5, H * 0.32];
        cx = at[0];
        cy = at[1];
      }

      const proj = (lx, ly, lz) => {
        const q = projLocal(lx, ly, lz);
        return { x: cx + q.x, y: cy + q.y, z: q.z };
      };
      const pt = (lx, ly, lz) => {
        const q = proj(lx, ly, lz);
        return [q.x, q.y];
      };

      const faceDir = yawDeg >= 0 ? 1 : -1;
      const far = faceDir;
      const near = -faceDir;
      const absYaw = Math.abs(yaw);
      const sinYaw = Math.sin(absYaw);

      return { headH, R, yawDeg, tiltDeg, pitchDeg, yaw, tilt, isChild, isAdult, chinY, eyeY, eyeSep, noseY, mouthY, cx, cy, proj, pt, faceDir, far, near, absYaw, sinYaw };
    }

    function head(s, opts = {}, legacyFigure = false) {
      const { headH, R, yawDeg, tiltDeg, pitchDeg, yaw, tilt, isChild, isAdult, chinY, eyeY, eyeSep, noseY, mouthY, cx, cy, proj, pt, faceDir, far, near, absYaw, sinYaw } = headFrame(opts);
      const skin = opts.skin ?? '#fde9df';
      const skinShadow = opts.shadow ?? s.mix(skin, '#d6988e', 0.42);
      const skinDeep = opts.shadow2 ?? s.mix(skinShadow, '#9c5e5c', 0.42);
      const skinSss = s.mix(skin, '#f4786a', 0.58);
      const skinInk = opts.ink ?? s.mix(skinDeep, '#4a2a2c', 0.58);
      const sunlitInk = s.mix(skinShadow, '#bc6d62', 0.46);
      const lightVec = resolveLightDir(opts.light, [cx, cy]);
      const lightAngleDeg = (Math.atan2(lightVec[1], lightVec[0]) * 180) / Math.PI;

      const hairCfg = opts.hair === false ? null : (typeof opts.hair === 'string' ? { color: opts.hair } : (opts.hair ?? { color: '#3b3748' }));
      const hairBase = hairCfg ? (hairCfg.color ?? '#3b3748') : '#3b3748';
      const hairMid = hairCfg?.mid ?? s.mix(hairBase, '#ffffff', 0.16);
      const hairShadow = hairCfg?.shadow ?? s.mix(hairBase, '#242645', 0.40);
      // Signature anime cool slate-lavender `2影` (`[img-129]`): lifts hair depth out of muddy monochrome grey!
      const hairDeep = hairCfg?.shadow2 ?? s.mix(hairShadow, '#656fa6', 0.30);
      const hairRim = hairCfg?.halo ?? hairCfg?.rim ?? hairCfg?.highlight ?? s.mix(hairBase, '#fffaf2', 0.72);
      const hairInk = hairCfg?.ink ?? s.mix(hairShadow, '#261f36', 0.52);

      const hoodRaw = opts.hood ? (typeof opts.hood === 'string' ? { color: opts.hood } : opts.hood) : null;
      const hoodUp = Boolean(hoodRaw && hoodRaw.up !== false && hoodRaw.worn !== false && hoodRaw.down !== true);
      const neckTop = pt(near * 0.10, chinY * 0.76, -0.12);
      const neckBase = pt(near * 0.15, chinY + (isChild ? 0.30 : isAdult ? 0.44 : 0.36), -0.20);
      const neckHalfW = R * (isChild ? 0.235 : isAdult ? 0.31 : 0.265);

      const partMode = String(opts.part ?? 'all').toLowerCase();
      const braid = hairCfg?.braid;
      const style = braid ? (typeof braid === 'string' ? braid : braid.style ?? (/braid/.test(hairCfg.style) ? hairCfg.style : 'braid')) : hairCfg?.style;
      const plait = ['braid', 'side_braid', 'twin_braids'].includes(style);
      const gathered = plait || ['bun', 'twintails', 'ponytail'].includes(style) && !(legacyFigure && style === 'ponytail');
      const behind = !plait || braid?.back === true;
      const drawGathered = () => {
        const tie = braid?.tie ?? hairCfg.tie ?? '#ad5467';
        for (const side of /^twin/.test(style) ? [far, near] : [near]) {
          const root = pt(side * (plait ? 0.80 : 0.90), plait ? 0.38 : -0.66, -0.26);
          const Q = (x, y) => [root[0] + side * headH * x, root[1] + headH * y];
          if (plait) {
            const axis = t => 0.12 * Math.sin(t * 3.4) + (style === 'side_braid' ? 0.13 : 0.03) * t;
            const length = clamp(Number((typeof braid === 'object' && braid ? braid.length : undefined) ?? 1.22), 0.55, 2.8);
            const end = Q(axis(1), length);
            s.fill(sickleLockPoly([end, Q(axis(1) + 0.02, length + 0.12), Q(axis(1) - 0.06, length + 0.24)], headH * 0.07, headH * 0.12), { color: hairMid, to: hairShadow });
            for (let i = 8; i >= 0; i--) {
              const t = i / 9, x = axis(t), y = t * length, w = 0.13 - i / 8 * 0.065, d = i % 2 ? -1 : 1, h = length / 9;
              const a = Q(x - d * w * 0.56, y - h * 0.18), b = Q(x + d * w, y + h * 0.32), c = Q(axis(t + 1 / 9) - d * w * 0.38, y + h * 1.35);
              s.fill(sickleLockPoly([a, b, c], w * headH * 0.9, w * headH * 1.32), { color: i % 2 ? hairMid : hairBase, to: hairDeep });
              s.stroke(roundOpen([b, Q(x + d * w * 0.5, y + h), c], 1), { color: hairInk, width: Math.max(0.48, headH * 0.012) });
              s.stroke([Q(x + d * w * 0.12, y + h * 0.16), Q(x + d * w * 0.55, y + h * 0.39)], { color: hairRim, width: headH * 0.018, opacity: 0.63 });
            }
            s.stroke([Q(axis(1) - 0.043, length), Q(axis(1) + 0.046, length + 0.012)], { color: tie, width: headH * 0.043 });
          } else if (style === 'bun') {
            s.fill({ ellipse: [...Q(0.04, -0.06), R * 0.58, R * 0.51, tiltDeg] }, { color: hairMid, to: hairDeep });
            s.stroke(roundOpen([Q(-0.13, -0.03), Q(-0.04, -0.23), Q(0.17, -0.19), Q(0.20, -0.06)], 2), { color: hairRim, width: R * 0.04, opacity: 0.58 });
            s.stroke([Q(-0.12, 0.11), Q(0.02, 0.15)], { color: tie, width: R * 0.08 });
          } else {
            for (const i of [1, 0]) s.fill(sickleLockPoly([root, Q(0.36 + i * 0.08, -0.14), Q(0.37, 0.64), Q(0.18 + i * 0.30, 1.2 - i * 0.19)], R * 0.27, R * 0.56), { color: i ? hairShadow : hairMid, to: hairDeep });
            s.stroke([Q(0.02, -0.04), Q(0.07, 0.06)], { color: tie, width: R * 0.10 });
          }
        }
      };
      if (gathered && behind && !hoodUp && partMode !== 'front') drawGathered();
      if (headH < 26 && !gathered && !opts.glasses) {
        const cr = roundClosed([
          pt(0, -1.04, 0), pt(far * 0.84, -0.3, 0.5), pt(far * 0.66, 0.52, 0.75),
          pt(0, chinY, 0.90), pt(near * 0.72, 0.44, 0.15), pt(near * 0.95, -0.35, -0.2),
        ], 2);
        if (opts.neck !== false) s.stroke([neckTop, neckBase], { width: neckHalfW * 1.85, color: skinShadow });
        s.fill(cr, { color: hoodUp ? hoodRaw.color : skin, to: skinShadow });
        if (hairCfg && !hoodUp) {
          const cap = roundClosed([
            pt(near * 1.05, 0.22, -0.2), pt(near * 0.85, -0.92, -0.1), pt(0, -1.16, 0.1),
            pt(far * 0.88, -0.78, 0.42), pt(far * 0.86, -0.10, 0.65), pt(0, -0.18, 0.92),
          ], 2);
          s.fill(cap, { color: hairBase, to: hairShadow });
        }
        return { center: [cx, cy], height: headH, radius: R, chin: pt(0, chinY, 0.90), neckTop, neckBase, crown: pt(0, -1.12, 0), proj: pt };
      }

      // 1. Chin-Sealed Recessed Hood Cavity OR S-Curved Multi-Lock Back Hair (`後ろ髪`)
      if (hoodUp && partMode !== 'back') {
        const hCol = hoodRaw.color ?? '#f2bd29';
        const rawIn = hoodRaw.inner ?? s.mix(hCol, '#252638', 0.66);
        const hCav = s.mix(rawIn, '#191d2e', 0.54);
        // Bottom edge stops strictly ABOVE `chinY - 0.10` so ZERO dark triangle can ever leak below the chin!
        const backHood = roundClosed([
          pt(near * 1.24, 0.64, -0.22),
          pt(near * 1.34, -0.20, -0.24),
          pt(near * 0.90, -1.26, -0.06),
          pt(0.05 * far, -1.38, 0.20),
          pt(far * 1.04, -0.94, 0.44),
          pt(far * 1.16, -0.04, 0.56),
          pt(far * 1.04, 0.68, 0.44),
          pt(0, chinY - 0.12, 0.28),
        ], 3);
        s.fill(backHood, { color: hCav, to: s.mix(hCav, '#101320', 0.42), softEdge: 0.6 });
      } else if (!hoodUp && partMode !== 'front' && hairCfg && hairCfg.back !== false) {
        const lenStyle = String(hairCfg.length ?? hairCfg.style ?? 'medium').toLowerCase();
        const isNone = lenStyle === 'none' || lenStyle === 'bald';
        if (!isNone) {
          const isLong = lenStyle.includes('long') || lenStyle === 'waist' || lenStyle === 'flowing';
          const isBob = lenStyle.includes('bob') || lenStyle === 'medium' || lenStyle === 'shoulder';
          const dropY = isLong ? chinY + 1.85 : isBob ? chinY + 0.58 : chinY + 0.12;
          const sway = Number(hairCfg.flow ?? hairCfg.wind ?? 0.08 * near) * R * 0.55;
          const backParts = [];
          // Unified flowing hair sheet (`後ろ髪の面塊` — smooth silhouette mass with shallow organic tip splits, never a 7-prong comb!)
          const wTopB = isLong ? 0.88 : 0.84;
          const wMidB = isLong ? 1.06 : isBob ? 0.88 : 0.82;
          const wBotB = isLong ? 1.16 : isBob ? 0.78 : 0.74;
          const bottomEdge = [];
          const tipN = isLong ? 4 : 3;
          for (let ti = 0; ti <= tipN * 2; ti++) {
            const u = ti / (tipN * 2);
            const sp = -wBotB + u * wBotB * 2;
            const isNotch = ti % 2 === 1;
            const yOff = isNotch ? -0.14 : 0.08 * Math.sin(u * Math.PI);
            const rawB = pt(sp, dropY + yOff, -0.24);
            bottomEdge.push([rawB[0] + sway * (isNotch ? 0.82 : 1.0), rawB[1]]);
          }
          const lMidB = pt(-wMidB, dropY * 0.48, -0.21);
          const rMidB = pt(wMidB, dropY * 0.48, -0.21);
          backParts.push({
            points: roundClosed([
              pt(-wTopB, -0.44, -0.18),
              [lMidB[0] + sway * 0.35, lMidB[1]],
              ...bottomEdge,
              [rMidB[0] + sway * 0.35, rMidB[1]],
              pt(wTopB, -0.44, -0.18),
            ], 2),
          });
          for (const sgn of [-1, 1]) {
            const r0 = pt(sgn * wTopB * 0.94, -0.32, -0.18);
            const m1 = [pt(sgn * (wMidB + 0.06), dropY * 0.52, -0.22)[0] + sway * 0.45, pt(sgn * wMidB, dropY * 0.52, -0.22)[1]];
            const t1 = [pt(sgn * (wBotB + 0.05), dropY - 0.06, -0.24)[0] + sway * 1.05, pt(sgn * wBotB, dropY - 0.06, -0.24)[1]];
            backParts.push({ points: sickleLockPoly([r0, m1, t1], R * 0.28, R * 0.22, 0.4) });
          }
          s.sculpt({
            parts: backParts,
            light: opts.light ?? lightAngleDeg,
            shadow: hairShadow,
            shadow2: hairDeep,
            waterEdge: 0.36,
            ink: { color: hairInk, width: Math.max(0.85, R * 0.020), role: 'hair', colorTrace: 0.82 },
          }, (l) => {
            const bTop = pt(0, -0.6, -0.18), bBot = pt(0, dropY, -0.24);
            l.fill([[cx - R * 2.4, bTop[1] - R], [cx + R * 2.4, bTop[1] - R], [cx + R * 2.4, bBot[1] + R], [cx - R * 2.4, bBot[1] + R]], {
              color: s.mix(hairBase, hairShadow, 0.24),
              to: hairDeep,
              angle: 92,
              mura: 0.10,
            });
          });
        }
      }
      if (partMode === 'back') {
        return { center: [cx, cy], height: headH, radius: R, chin: pt(0, chinY, 0.90), neckTop, neckBase, crown: pt(0, -1.12, 0), proj: pt };
      }
      // 1b. Hood Dome Back & Recessed Inner Shadow Cavity (`フード奥影` — BEHIND neck, face & bangs so chin breathes cleanly like [img-182]!)
      if (hoodUp) {
        const hCol = hoodRaw.color ?? '#f2bd29';
        const hShad = hoodRaw.shadow ?? s.mix(hCol, '#343a32', 0.42);
        const hDeep = s.mix(hShad, '#141920', 0.56);
        const hInk = hoodRaw.ink ?? s.mix(hShad, '#221e1a', 0.62);
        const domeBack = roundClosed([
          pt(near * 1.02, chinY + 0.34, 0.18),
          pt(near * 1.24, 0.46, -0.08),
          pt(near * 1.28, -0.24, -0.18),
          pt(near * 0.92, -1.20, -0.06),
          pt(0.06 * far, -1.36, 0.20),
          pt(far * 0.98, -0.96, 0.46),
          pt(far * 1.08, -0.06, 0.56),
          pt(far * 0.96, 0.64, 0.52),
          pt(far * 0.80, chinY + 0.34, 0.58),
          pt(0, chinY + 0.40, 0.54),
        ], 2);
        s.sculpt({
          parts: [{ points: domeBack }],
          light: opts.light ?? lightAngleDeg,
          shadow: hShad,
          shadow2: hDeep,
          waterEdge: 0.30,
          ink: { color: hInk, width: Math.max(1.0, R * 0.025), role: 'cloth', colorTrace: 0.76 },
        }, (hc) => {
          hc.fill([[cx - R * 2.1, cy - R * 2.0], [cx + R * 2.1, cy - R * 2.0], [cx + R * 2.1, cy + R * 2.1], [cx - R * 2.1, cy + R * 2.1]], {
            color: hCol, to: hShad, angle: lightAngleDeg, mura: 0.10,
          });
        });
        const cavPoly = roundClosed([
          pt(near * 0.88, chinY + 0.28, 0.34),
          pt(near * 0.98, 0.30, 0.20),
          pt(near * 0.88, -0.84, 0.34),
          pt(0.04 * far, -1.08, 0.58),
          pt(far * 0.82, -0.86, 0.56),
          pt(far * 0.90, 0.36, 0.66),
          pt(far * 0.72, chinY + 0.26, 0.66),
          pt(0, chinY + 0.34, 0.64),
        ], 2);
        s.fill(cavPoly, { color: hDeep, to: s.mix(hDeep, '#0d1016', 0.45), opacity: 0.92, crisp: true });
      }
      // 2. Anatomical Curved Neck (`首`) + Crisp Coral-Rimmed Sub-Chin Shadow (`顎の落ち影`) + Sternomastoid Hint
      if (opts.neck !== false) {
        const nx = -(neckBase[1] - neckTop[1]);
        const ny = neckBase[0] - neckTop[0];
        const nl = Math.hypot(nx, ny) || 1;
        const ux = nx / nl, uy = ny / nl;
        const wTop = neckHalfW * 0.90;
        const wMid = neckHalfW * 0.86;
        const wBot = neckHalfW * 1.14;
        const nMid = [neckTop[0] * 0.52 + neckBase[0] * 0.48, neckTop[1] * 0.52 + neckBase[1] * 0.48];
        const neckPoly = roundClosed([
          [neckTop[0] - ux * wTop, neckTop[1] - uy * wTop],
          [neckTop[0] + ux * wTop, neckTop[1] + uy * wTop],
          [nMid[0] + ux * wMid, nMid[1] + uy * wMid],
          [neckBase[0] + ux * wBot, neckBase[1] + uy * wBot],
          [neckBase[0] - ux * wBot, neckBase[1] - uy * wBot],
          [nMid[0] - ux * wMid, nMid[1] - uy * wMid],
        ], 2);
        s.fill(neckPoly, {
          color: s.mix(skin, skinShadow, 0.22),
          to: skinShadow,
          angle: lightAngleDeg,
          mura: 0.04,
          crisp: true,
        });
        // Curved cel chin cast shadow (`顎の落ち影`)
        const castMid = [neckTop[0] * 0.44 + neckBase[0] * 0.56, neckTop[1] * 0.44 + neckBase[1] * 0.56];
        const chinCast = roundClosed([
          [neckTop[0] - ux * wTop * 0.96, neckTop[1] - uy * wTop * 0.96],
          [neckTop[0] + ux * wTop * 0.96, neckTop[1] + uy * wTop * 0.96],
          [castMid[0] + ux * wMid * 0.88, castMid[1] + uy * wMid * 0.88],
          [castMid[0] + ux * faceDir * wMid * 0.14, castMid[1] + R * 0.07],
          [castMid[0] - ux * wMid * 0.56, castMid[1] - uy * wMid * 0.56],
        ], 2);
        s.fill(chinCast, { color: skinDeep, opacity: 0.66, softEdge: 0.5, crisp: true });
        // Delicate sternocleidomastoid tendon hint (`胸鎖乳突筋`)
        if (R >= 24) {
          const scm0 = [nMid[0] + ux * near * wMid * 0.22, nMid[1] - R * 0.04];
          const scm1 = [neckBase[0] + ux * far * wBot * 0.16, neckBase[1] + R * 0.02];
          s.stroke([scm0, scm1], { width: Math.max(0.75, R * 0.020), color: skinShadow, opacity: 0.52, taper: [0.2, 0.9, 0.2] });
        }
        s.stroke([[neckTop[0] - ux * wTop, neckTop[1] - uy * wTop], [nMid[0] - ux * wMid, nMid[1] - uy * wMid], [neckBase[0] - ux * wBot, neckBase[1] - uy * wBot]], {
          width: Math.max(0.85, R * 0.024), color: skinInk, autoTrace: 0.76,
        });
        s.stroke([[neckTop[0] + ux * wTop, neckTop[1] + uy * wTop], [nMid[0] + ux * wMid, nMid[1] + uy * wMid], [neckBase[0] + ux * wBot, neckBase[1] + uy * wBot]], {
          width: Math.max(0.85, R * 0.024), color: skinInk, autoTrace: 0.76,
        });
      }

      // 3. Far Ear + Continuous Ogee Cheek-to-Jaw Face Mask (`輪郭・色トレス断線`) + Near Ear
      const pEarL = proj(-0.86, eyeY + 0.16, -0.04);
      const pEarR = proj(0.86, eyeY + 0.16, -0.04);
      const earStyleStr = String((typeof opts.hair === 'object' && opts.hair ? (opts.hair.length ?? opts.hair.style) : '') ?? '').toLowerCase();
      const sidelocksCoverEar = !/buzz|crop|bald|slick|pixie/.test(earStyleStr) && (typeof opts.hair !== 'object' || opts.hair?.sidelocks !== false);
      const drawEar = (ep, sideSgn) => {
        if (hoodUp || opts.hair === false) return;
        const ew = R * (sideSgn === near ? (sidelocksCoverEar ? 0.115 : 0.155) : 0.08 * Math.max(0.2, 1 - sinYaw * 1.4));
        const eh = R * (sidelocksCoverEar ? 0.22 : 0.27);
        if (ew < 1.8) return;
        const earPts = roundClosed([
          [ep.x - sideSgn * ew * 0.3, ep.y - eh * 0.65],
          [ep.x + sideSgn * ew * 0.95, ep.y - eh * 0.45],
          [ep.x + sideSgn * ew * 0.86, ep.y + eh * 0.35],
          [ep.x + sideSgn * ew * 0.22, ep.y + eh * 0.68],
          [ep.x - sideSgn * ew * 0.35, ep.y + eh * 0.32],
        ], 2);
        s.fill(earPts, { color: skin, to: s.mix(skinShadow, skinSss, 0.28), crisp: true });
        s.fill({ ellipse: [ep.x + sideSgn * ew * 0.32, ep.y - eh * 0.04, ew * 0.36, eh * 0.32, 0] }, {
          color: skinSss, opacity: 0.36, softEdge: 1.0, crisp: true,
        });
        s.stroke(earPts.slice(1, Math.max(4, earPts.length - 3)), { width: Math.max(0.8, R * 0.022), color: sunlitInk });
      };
      if (yawDeg >= 0 && pEarR.z > -0.65) drawEar(pEarR, 1);
      if (yawDeg < 0 && pEarL.z > -0.65) drawEar(pEarL, -1);

      const farCompress = clamp(1 - sinYaw * 0.30, 0.60, 1.0);
      const cheekBulge = sinYaw * (isChild ? 0.15 : 0.11);
      // True 3/4 anime ogee curve (`[img-129]`): temple indent -> zygomatic cheek bulge -> buccal dip -> delicate rounded-V chin!
      const farProfile = [
        pt(far * 0.72 * farCompress, -0.58, 0.56),
        pt(far * 0.76 * farCompress, eyeY - 0.08, 0.68),
        pt(far * (0.80 * farCompress + cheekBulge), eyeY + 0.25, 0.76),
        pt(far * (0.68 * farCompress + cheekBulge * 0.52), mouthY - 0.10, 0.82),
        pt(far * 0.48 * farCompress, chinY - 0.16, 0.87),
        pt(far * 0.16 * farCompress, chinY - 0.02, 0.91),
        pt(0, chinY, 0.92),
      ];
      const nearJaw = [
        pt(near * 0.18, chinY - 0.02, 0.88),
        pt(near * (isChild ? 0.58 : 0.52), chinY - 0.18, 0.66),
        pt(near * 0.82, mouthY - 0.06, 0.28),
        pt(near * 0.92, eyeY + 0.18, -0.02),
        pt(near * 0.88, -0.56, -0.06),
      ];
      const faceLoop = roundClosed([
        pt(0, -0.82, 0.32),
        ...farProfile,
        ...nearJaw,
      ], 3);

      s.clip(faceLoop, (fc) => {
        fc.fill(faceLoop, {
          color: skin,
          to: s.mix(skin, skinShadow, 0.20),
          angle: lightAngleDeg,
          mura: 0.05,
        });
        // Temple/side-plane 1影 cel shadow with coral subsurface terminator (`水彩境界`)
        const shadowSide = (lightVec[0] * far < 0) ? far : near;
        const sideShad = roundClosed([
          pt(shadowSide * 0.98, -0.70, 0.05),
          pt(shadowSide * 0.54, -0.45, 0.68),
          pt(shadowSide * 0.58, eyeY + 0.30, 0.76),
          pt(shadowSide * 0.42, chinY - 0.10, 0.86),
          pt(0, chinY + 0.04, 0.92),
          pt(shadowSide * 0.96, chinY, 0.12),
        ], 2);
        fc.fill(sideShad, { color: skinShadow, opacity: 0.38, edgePool: 0.34, softEdge: Math.max(0.8, R * 0.025) });

        // Soft warm watercolor cheek blush (`チーク` — `[img-129]` & `[img-182]`) + tiny dewdrop highlight!
        const blushCol = opts.blush === false ? null : (typeof opts.blush === 'string' ? opts.blush : s.mix(skin, '#f3827d', isChild ? 0.50 : 0.38));
        if (blushCol) {
          const bNear = pt(near * (eyeSep + 0.10), eyeY + 0.33, 0.76);
          const bFar = pt(far * (eyeSep + 0.05) * farCompress, eyeY + 0.32, 0.80);
          fc.fill({ ellipse: [bNear[0], bNear[1], R * 0.23, R * 0.115, 0] }, { color: blushCol, opacity: 0.44, softEdge: Math.max(3, R * 0.10), crisp: true });
          fc.fill({ ellipse: [bFar[0], bFar[1], R * 0.18 * farCompress, R * 0.10, 0] }, { color: blushCol, opacity: 0.38, softEdge: Math.max(3, R * 0.09), crisp: true });
          if (R >= 26) {
            fc.fill({ ellipse: [bNear[0] - near * R * 0.04, bNear[1] - R * 0.03, R * 0.038, R * 0.018, -0.2] }, {
              color: '#ffffff', opacity: 0.68, crisp: true,
            });
          }
        }
      });

      // Broken warm `色トレス` cheek-to-chin contour (`[img-129]`): pauses briefly at sunlit cheek peak so skin breathes!
      const farCurve = roundOpen(farProfile.slice(1), 2);
      const breakIdx = Math.floor(farCurve.length * 0.34);
      if (R >= 28 && farCurve.length >= 8) {
        s.stroke(farCurve.slice(0, Math.max(2, breakIdx)), {
          width: Math.max(0.9, R * 0.025), color: sunlitInk, taper: [0.4, 0.95, 0.25],
        });
        s.stroke(farCurve.slice(Math.min(farCurve.length - 2, breakIdx + 1)).concat(roundOpen(nearJaw.slice(0, 4), 2)), {
          width: Math.max(1.0, R * 0.028), color: skinInk, autoTrace: 0.76, taper: [0.35, 1.0, 0.35],
        });
      } else {
        s.stroke(roundOpen([...farProfile.slice(1), ...nearJaw.slice(0, 4)], 2), {
          width: Math.max(0.95, R * 0.028), color: skinInk, autoTrace: 0.76, taper: [0.35, 1.0, 0.35],
        });
      }

      if (yawDeg >= 0 && pEarL.z > -0.65 && !(hoodUp && sinYaw < 0.12)) drawEar(pEarL, -1);
      if (yawDeg < 0 && pEarR.z > -0.65 && !(hoodUp && sinYaw < 0.12)) drawEar(pEarR, 1);
      // 4. Foreshortened Jewel Eyes (`瞳`), Brows, Nose Drop-Shadow & Broken Rose-Lip Mouth
      const eyeCfg = typeof opts.eyes === 'string' ? { color: opts.eyes } : (opts.eyes ?? {});
      const eyeColor = eyeCfg.color ?? '#4a7fc4';
      const eyeGlow = eyeCfg.glow ?? s.mix(eyeColor, '#bdf4ff', 0.56);
      const eyeDark = eyeCfg.dark ?? s.mix(eyeColor, '#16142b', 0.72);
      const lashCol = eyeCfg.lash ?? s.mix(hairInk, '#1c1526', 0.60);
      const look = eyeCfg.look ?? opts.look ?? [faceDir * 0.14, 0.04];

      const pEyeL = proj(-eyeSep, eyeY, 0.79);
      const pEyeR = proj(eyeSep, eyeY, 0.79);
      const baseEyeRx = R * (isChild ? 0.212 : isAdult ? 0.172 : 0.196) * Number(eyeCfg.size ?? 1);
      const baseEyeRy = baseEyeRx * Number(eyeCfg.open ?? (opts.expr === 'smile' ? 0.96 : isChild ? 1.18 : 1.10));
      const scaleL = yawDeg > 0 ? 1.03 : clamp(Math.cos(absYaw * 1.06), 0.48, 1);
      const scaleR = yawDeg < 0 ? 1.03 : clamp(Math.cos(absYaw * 1.06), 0.48, 1);
      const expr = String(opts.expr ?? eyeCfg.expr ?? 'calm').toLowerCase();

      const drawEyeSide = (ep, sc, sideSgn) => {
        if (sc < 0.24) return;
        if (expr === 'closed' || expr === 'blink' || expr === 'happy') {
          const arch = expr === 'happy' ? -R * 0.068 : R * 0.036;
          const ew = baseEyeRx * sc * 1.04;
          s.stroke(roundOpen([
            [ep.x - ew, ep.y + (expr === 'happy' ? R * 0.025 : 0)],
            [ep.x, ep.y + arch],
            [ep.x + ew, ep.y + R * 0.020],
          ], 1.8), { width: Math.max(1.75, R * 0.062), color: lashCol, taper: [0.35, 1.0, 0.30] });
          return;
        }
        s.iris([ep.x, ep.y], {
          rx: baseEyeRx * sc,
          ry: baseEyeRy * (0.93 + 0.07 * sc),
          color: eyeColor,
          glow: eyeGlow,
          dark: eyeDark,
          lashColor: lashCol,
          facing: -sideSgn,
          look,
          shape: 'anime',
          tilt: sideSgn * (isChild ? 2 : 3.5) + tiltDeg,
          crease: R >= 22,
          lowerLid: R >= 22,
        });
      };
      if (yawDeg >= 0) { drawEyeSide(pEyeR, scaleR, 1); drawEyeSide(pEyeL, scaleL, -1); }
      else { drawEyeSide(pEyeL, scaleL, -1); drawEyeSide(pEyeR, scaleR, 1); }

      const browLift = expr === 'surprised' ? -0.08 : expr === 'gentle' ? -0.025 : expr === 'determined' || expr === 'serious' ? 0.035 : -0.01;
      const browPaths = [];
      for (const [sgn, sc] of [[-1, scaleL], [1, scaleR]]) {
        if (sc < 0.28) continue;
        const bw = 0.168 * sc;
        const by = eyeY - (isChild ? 0.25 : 0.235) + browLift;
        const innerDip = (expr === 'determined' || expr === 'serious') ? 0.038 : expr === 'gentle' ? -0.022 : -0.014;
        const bp = roundOpen([
          pt(sgn * (eyeSep - bw * 0.80), by + innerDip, 0.83),
          pt(sgn * eyeSep, by - 0.048, 0.82),
          pt(sgn * (eyeSep + bw * 0.95), by + 0.018, 0.77),
        ], 2);
        browPaths.push(bp);
        s.stroke(bp, { width: Math.max(0.82, R * 0.021), color: s.mix(hairInk, skinSss, 0.42), opacity: 0.62, taper: [0.4, 1.0, 0.18] });
      }

      // Delicate anime nose wedge shadow + bridge dewdrop highlight (`[img-129]`)
      const pNose = pt(far * 0.07 * (0.35 + sinYaw), noseY, 0.96);
      const pNoseTop = pt(far * 0.03 * (0.3 + sinYaw), noseY - 0.10, 0.92);
      const pNoseBase = pt(0, noseY + 0.045, 0.91);
      s.fill([
        pNoseTop,
        pNose,
        [pNoseBase[0] + near * R * 0.045, pNoseBase[1] + R * 0.015],
      ], { color: s.mix(skinShadow, skinSss, 0.25), opacity: 0.56, crisp: true });
      if (R >= 26) {
        s.fill({ ellipse: [pNose[0] - far * R * 0.022, pNose[1] - R * 0.025, R * 0.024, R * 0.038, 0] }, {
          color: '#fffaf6', opacity: 0.75, crisp: true,
        });
      }
      s.stroke([pNoseTop, pNose], { width: Math.max(0.75, R * 0.021), color: skinInk, opacity: 0.68, taper: [0.2, 1.0] });

      // Soft rose lower-lip cushion + center-broken anime mouth line (`口元`)
      const mHalf = (isChild ? 0.12 : 0.135) * (expr === 'smile' || expr === 'happy' ? 1.18 : 0.88);
      const mCornerY = expr === 'smile' || expr === 'happy' ? -0.032 : expr === 'serious' ? 0.016 : -0.008;
      const mL = pt(-mHalf * (yawDeg < 0 ? 0.72 : 1), mouthY + mCornerY, 0.90);
      const mC = pt(far * 0.02, mouthY + 0.018, 0.94);
      const mR = pt(mHalf * (yawDeg > 0 ? 0.72 : 1), mouthY + mCornerY, 0.90);
      const lipTint = s.mix(skin, '#ea7d7c', 0.48);
      s.fill({ ellipse: [mC[0], mC[1] + R * 0.022, R * 0.068, R * 0.028, 0] }, { color: lipTint, opacity: 0.42, softEdge: 1.2, crisp: true });
      if (expr === 'open' || expr === 'surprised') {
        const mBot = pt(far * 0.02, mouthY + 0.09, 0.91);
        s.fill(roundClosed([mL, mC, mR, mBot], 2), { color: '#9c4b52', to: '#dc7c7e', crisp: true });
      } else {
        const gapL = [mL[0] * 0.40 + mC[0] * 0.60, mL[1] * 0.40 + mC[1] * 0.60];
        const gapR = [mR[0] * 0.40 + mC[0] * 0.60, mR[1] * 0.40 + mC[1] * 0.60];
        s.stroke([mL, gapL], { width: Math.max(0.78, R * 0.022), color: skinInk, opacity: 0.78 });
        s.stroke([gapR, mR], { width: Math.max(0.78, R * 0.022), color: skinInk, opacity: 0.78 });
      }
      if (gathered && !behind && !hoodUp) drawGathered();
      // 5. Spherical Cranium + Hierarchical Sickle Bangs (`主束・副束`) + `前髪肌透け` + S-Wave Sidelocks (`横髪`) + `遊び毛`
      if (hairCfg) {
        const bSpec = hairCfg.bangs;
        const noBangs = bSpec === false || bSpec === 0 || String(bSpec ?? '').toLowerCase() === 'none';
        const bStr = typeof bSpec === 'string' ? bSpec.toLowerCase() : '';
        const isParted = /part|center|curtain/.test(bStr);
        const isSwept = /swept|side|asym/.test(bStr);
        const isHime = /hime|blunt|straight|full/.test(bStr);
        const numBangs = Number(bSpec);
        const bangCount = noBangs ? 0 : (Number.isFinite(numBangs) && numBangs > 0 ? clamp(Math.round(numBangs), 4, 9) : 7);
        const partU = isSwept ? (yawDeg >= 0 ? 0.30 : 0.70) : (isParted ? (yawDeg >= 0 ? 0.44 : 0.56) : 0.48);
        const crownApexY = hoodUp ? -1.04 : -1.24;
        const swayPx = (hoodUp ? 0.22 : 1.0) * Number(hairCfg.flow ?? hairCfg.wind ?? 0.06 * near) * R * 0.34;

        // Upper spherical cranium + hierarchical sickle bang locks merged in ONE seamless `s.sculpt` silhouette!
        const domePts = [];
        for (let k = 0; k <= 16; k++) {
          const u = -1 + (k / 16) * 2;
          const domeH = Math.sqrt(Math.max(0, 1 - u * u * 0.99));
          const lx = u * (hoodUp ? 0.84 : 1.03);
          const ly = -0.14 + (crownApexY + 0.14) * domeH;
          const isNearSide = (u < 0 && near < 0) || (u > 0 && near > 0);
          const lz = isNearSide ? -0.14 * Math.abs(u) + 0.08 * domeH : 0.48 * Math.abs(u) + 0.10 * domeH;
          domePts.push(pt(lx, ly, lz));
        }
        const innerCapY = noBangs ? -0.36 : -0.42;
        const partX = (-0.8 + partU * 1.6) * 0.60;
        const capBase = roundClosed(domePts.concat([
          pt(hoodUp ? 0.80 : 0.99, -0.12, yawDeg < 0 ? -0.02 : 0.52),
          pt(0.52, innerCapY + 0.06, yawDeg < 0 ? 0.14 : 0.72),
          pt(partX, innerCapY - (isParted || isSwept ? 0.14 : 0.04), 0.86),
          pt(-0.52, innerCapY + 0.06, yawDeg > 0 ? 0.14 : 0.72),
          pt(hoodUp ? -0.80 : -0.99, -0.12, yawDeg > 0 ? -0.02 : 0.52),
        ]), 2);

        const hairParts = [{ points: capBase }];
        const dropTips = [];
        const strandCreases = [];
        const lockShadows = [];
        if (bangCount > 0) {
          // Sweeping anime curved bangs (`主束・副束`, [img-129]): wide overlapping roots converging at crown parting, undulating asymmetric crescent tips (zero horizontal comb bar!)
          const widthWeights = [1.14, 0.94, 1.24, 0.86, 1.18, 0.92, 1.10];
          const lenOffsets = [0.20, 0.06, 0.12, -0.03, 0.10, 0.04, 0.22];
          for (let bi = 0; bi < bangCount; bi++) {
            const u = bi / (bangCount - 1);
            const distPart = Math.abs(u - partU);
            const span = hoodUp ? 0.74 : 0.84;
            const rawLx = -span + u * span * 2;
            const dirFromPart = u >= partU ? 1 : -1;
            const curveOut = isHime ? 0.02 * dirFromPart : (isSwept ? (0.14 * far + 0.07 * dirFromPart) : 0.10 * dirFromPart * (0.4 + distPart));
            const partGapLift = (isParted || isSwept) && distPart < 0.14 ? -0.11 * (1 - distPart / 0.14) : 0;
            const archY = isHime
              ? eyeY - 0.04 + 0.03 * Math.sin(u * Math.PI)
              : eyeY + lenOffsets[bi % lenOffsets.length] + partGapLift;
            const rPt = pt(rawLx * 0.52 + partX * 0.42, -0.78, 0.52);
            const mPt = pt(rawLx * 0.84 + curveOut * 0.48, -0.18 + (bi % 2 === 0 ? 0.03 : -0.04), 0.84);
            const tRaw = pt(clamp(rawLx + curveOut, -0.96, 0.96), archY, 0.90 - Math.abs(rawLx) * 0.24);
            const tPt = [tRaw[0] + swayPx * 0.52, tRaw[1]];
            const wScale = widthWeights[bi % widthWeights.length] * (isParted && distPart < 0.11 ? 0.78 : 1.0);
            const wR = R * 0.35 * wScale;
            const wM = R * (isHime ? 0.27 : 0.225) * wScale;
            hairParts.push({ points: sickleLockPoly([rPt, mPt, tPt], wR, wM, 0.20) });
            dropTips.push([tPt[0] + near * R * 0.020, tPt[1] + R * 0.036]);
            if (bi % 2 === 1 && R >= 20) {
              lockShadows.push(sickleLockPoly([rPt, mPt, [tPt[0], tPt[1] - R * 0.04]], wR * 0.42, wM * 0.44, 0.18));
            }
            if (bi > 0 && R >= 18) {
              const cTopPt = pt(rawLx * 0.56 + partX * 0.36 - (span / bangCount) * 0.45, -0.68, 0.64);
              const cMidPt = pt(rawLx * 0.80 - (span / bangCount) * 0.55 + curveOut * 0.30, -0.24, 0.84);
              const cBotPt = pt(rawLx * 0.90 - (span / bangCount) * 0.62 + curveOut * 0.48, eyeY - 0.02, 0.88);
              strandCreases.push(roundOpen([cTopPt, cMidPt, cBotPt], 2));
            }
          }
        }

        // Cheek-framing S-wave tapered sidelocks (`横髪` — tucked INSIDE spherical crown silhouette so temple curve stays 100% silky!)
        if (hairCfg.sidelocks !== false) {
          const lenMode = String(hairCfg.length ?? hairCfg.style ?? 'medium').toLowerCase();
          const sDrop = hoodUp ? chinY * 0.70 : (lenMode === 'short' ? chinY * 0.72 : lenMode.includes('long') ? chinY + 0.78 : chinY + 0.38);
          const xSide = hoodUp ? 0.76 : 0.92;
          for (const sideSgn of [-1, 1]) {
            const zS = sideSgn === near ? -0.04 : 0.48;
            const p0 = proj(sideSgn * 0.52, -0.64, zS + 0.12);
            if (p0.z < -0.45) continue;
            const p1 = pt(sideSgn * (xSide - 0.01), -0.08, zS + 0.08);
            const p2 = [pt(sideSgn * (xSide - 0.10), chinY * 0.68, zS + 0.16)[0] + swayPx * 0.42, pt(sideSgn * (xSide - 0.10), chinY * 0.68, zS + 0.16)[1]];
            const p3 = [pt(sideSgn * (xSide - 0.20), sDrop, zS + 0.18)[0] + swayPx * 0.82, pt(sideSgn * (xSide - 0.20), sDrop, zS + 0.18)[1]];
            const wSide = R * (hoodUp ? 0.19 : (sideSgn === near ? 0.30 : 0.23));
            hairParts.push({ points: sickleLockPoly([[p0.x, p0.y], p1, p2, p3], wSide * 0.72, wSide * 0.94, 0.34) });
            if (!hoodUp && R >= 24) {
              const q2 = [p2[0] + sideSgn * R * 0.06, p2[1] - R * 0.03];
              const q3 = [p3[0] + sideSgn * R * 0.08, p3[1] - R * 0.10];
              hairParts.push({ points: sickleLockPoly([[p0.x + sideSgn * R * 0.03, p0.y + R * 0.06], p1, q2, q3], wSide * 0.48, wSide * 0.40, 0.25) });
            }
          }
        }

        // Curved lock-following forehead shadow (`前髪の落ち影`) BEFORE sculpting hair
        if (dropTips.length >= 3) {
          const shLoop = roundClosed([
            pt(-0.80, -0.44, 0.48),
            ...dropTips,
            pt(0.80, -0.44, 0.48),
          ], 2);
          s.fill(shLoop, { color: s.mix(skinShadow, '#b97878', 0.34), opacity: 0.26, softEdge: Math.max(1.2, R * 0.036), crisp: true });
        }

        // Unified sculptural hair render + internal strand creases + clipped lower-bang `前髪肌透け` + broken `天使の輪`!
        const sukashiCol = s.mix(skin, '#f59e8b', 0.36);
        const hairSss = s.mix(hairBase, hairShadow, 0.48);
        s.sculpt({
          parts: hairParts,
          light: opts.light ?? lightAngleDeg,
          shadow: hairShadow,
          shadow2: hairDeep,
          sss: hairSss,
          waterEdge: 0.34,
          ink: { color: hairInk, width: Math.max(0.88, R * 0.022), role: 'hair', colorTrace: 0.82 },
        }, (hc) => {
          const cTop = pt(0, crownApexY, 0.2), cBot = pt(0, chinY + 0.8, 0.4);
          hc.fill([[cx - R * 2.2, cTop[1] - R * 0.6], [cx + R * 2.2, cTop[1] - R * 0.6], [cx + R * 2.2, cBot[1] + R], [cx - R * 2.2, cBot[1] + R]], {
            color: hairMid,
            to: hairBase,
            angle: 88,
            mura: 0.08,
          });
          // Clipped lower-tip `前髪肌透け` ONLY across bang tips over forehead (never across upper crown!)
          if (bangCount > 0) {
            const skCenter = pt(far * 0.04, eyeY - 0.05, 0.90);
            hc.fill({ ellipse: [skCenter[0], skCenter[1], R * 0.60, R * 0.17, rad(tiltDeg)] }, {
              color: sukashiCol,
              opacity: 0.38,
              softEdge: Math.max(3, R * 0.11),
              crisp: true,
            });
          }
          // Subtle `1影` lock ribbons + delicate internal anime hair-lock parting creases (`髪の分け目線`)
          for (const ls of lockShadows) {
            hc.fill(ls, { color: hairShadow, opacity: 0.28, softEdge: 1.0, crisp: true });
          }
          for (const cr of strandCreases) {
            hc.stroke(cr, {
              width: Math.max(0.75, R * 0.018),
              color: s.mix(hairShadow, hairInk, 0.42),
              opacity: 0.44,
              taper: [0.10, 0.95, 0.25],
            });
          }
          // Broken `天使の輪` specular slivers across curved bang arch
          if (hairCfg.halo !== false && !hoodUp) {
            for (let dk = 0; dk < 5; dk++) {
              const du = -0.58 + (dk / 4) * 1.16;
              if ((isParted || isSwept) && Math.abs((du + 0.8) / 1.6 - partU) < 0.10) continue;
              const dy = -0.52 + 0.06 * Math.cos(du * 2.2) + (dk % 2 === 0 ? -0.018 : 0.022);
              const dw = dk === 2 ? 0.088 : 0.058;
              const dPoly = roundClosed([
                pt(du - dw, dy + 0.01, 0.79),
                pt(du - dw * 0.15, dy - 0.055, 0.81),
                pt(du + dw, dy - 0.01, 0.79),
                pt(du + dw * 0.15, dy + 0.052, 0.81),
              ], 1);
              hc.fill(dPoly, { color: hairRim, opacity: 0.74, softEdge: 0.6, crisp: true });
            }
          }
        });

        // `透かし眉` (brows subtly visible through bangs at 0.28 opacity — pure anime craftsmanship!)
        if (bangCount > 0 && R >= 22) {
          for (const bp of browPaths) {
            s.stroke(bp, { width: Math.max(0.85, R * 0.024), color: s.mix(hairInk, skinSss, 0.35), opacity: 0.28, taper: [0.4, 1.0, 0.2] });
          }
        }

        // Delicate airy flyaway strands (`遊び毛` — `[img-129]`) breaking outer silhouette rigidity
        if (!hoodUp && hairCfg.flyaways !== false && R >= 20) {
          for (const sideSgn of [-1, 1]) {
            const zS = sideSgn === near ? -0.06 : 0.46;
            const f0 = pt(sideSgn * 0.94, -0.38, zS);
            const f1 = [f0[0] + sideSgn * R * 0.14 + swayPx * 0.3, f0[1] + R * 0.20];
            const f2 = [f0[0] + sideSgn * R * 0.06 + swayPx * 0.6, f0[1] + R * 0.48];
            s.stroke(roundOpen([f0, f1, f2], 2), {
              width: Math.max(0.72, R * 0.019), color: hairMid, opacity: 0.84, taper: [0.6, 0.95, 0.08],
            });
          }
        }
        if (hairCfg.ahoge && !hoodUp) {
          const ah0 = pt(near * 0.08, crownApexY + 0.04, 0.12);
          const ah1 = [ah0[0] + far * R * 0.15, ah0[1] - R * 0.28];
          const ah2 = [ah0[0] + far * R * 0.36, ah0[1] - R * 0.12];
          s.stroke(roundOpen([ah0, ah1, ah2], 2), { width: Math.max(1.3, R * 0.048), color: hairMid, taper: [0.65, 1.0, 0.08] });
        }
      }

      if (opts.glasses && partMode !== 'back') {
        const spec = typeof opts.glasses === 'string' ? { kind: opts.glasses } : opts.glasses;
        const color = spec.color ?? s.mix(hairInk, '#3e3230', 0.52), width = Number(spec.width ?? Math.max(0.75, headH * 0.016));
        const rims = {};
        for (const side of [far, near]) {
          const ep = side < 0 ? pEyeL : pEyeR;
          const rx = Math.min(R * 0.30, R * eyeSep * Math.cos(yaw) * 0.88) * (side === far ? clamp(Math.cos(yaw) * 0.82 + 0.24, 0.58, 1) : 1);
          const ry = R * (spec.kind === 'oval' || spec.kind === 'rect' ? 0.20 : 0.265);
          const Q = (x, y) => [ep.x + rx * x * Math.cos(tilt) - ry * y * Math.sin(tilt), ep.y + rx * x * Math.sin(tilt) + ry * y * Math.cos(tilt)];
          const ring = Array.from({ length: 33 }, (_, i) => {
            const a = Math.PI * i / 16, power = spec.kind === 'rect' ? 0.48 : 1;
            const v = t => Math.sign(t) * Math.abs(t) ** power;
            return Q(v(Math.cos(a)), v(Math.sin(a)));
          });
          if (spec.tint !== false) s.fill(ring, { color: typeof spec.tint === 'string' ? spec.tint : '#d8eaf6', opacity: typeof spec.tint === 'number' ? clamp(spec.tint) : 0.11, crisp: true });
          s.stroke(spec.kind === 'half' ? ring.slice(16) : ring, { color, width });
          if (spec.glare !== false) s.stroke([Q(-0.52, -0.05), Q(-0.16, -0.60)], { color: '#ffffff', width: Math.max(0.6, width * 0.78), opacity: Number(spec.glare ?? 0.78) });
          rims[side] = Q(-side, -0.06);
          if (side === near) s.stroke([Q(side, -0.04), pt(near * 0.80, eyeY - 0.05, 0.04)], { color, width: width * 0.92, opacity: 0.88 });
        }
        const a = rims[-1], b = rims[1];
        s.stroke(roundOpen([a, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - R * 0.08], b], 2), { color, width });
      }

      // 6. Slender Arched Hood Brim Visor & Tailored V-Lapel Collar (`フード前縁・襟合わせ`, [img-182] — chin stays open & crisp, zero doughnut ring!)
      if (hoodUp) {
        const hCol = hoodRaw.color ?? '#f2bd29';
        const hShad = hoodRaw.shadow ?? s.mix(hCol, '#343a32', 0.42);
        const hDeep = s.mix(hShad, '#1a2028', 0.42);
        const hRim = hoodRaw.rim ?? s.mix(hCol, '#fffdf4', 0.28);
        const hInk = hoodRaw.ink ?? s.mix(hShad, '#221e1a', 0.62);

        // Arched upper visor lip + side cheek flaps tapering to collar below chin (`chinY + 0.16..0.42`) without encircling chin!
        const visorArch = roundClosed([
          pt(near * 0.62, chinY + 0.24, 0.42),
          pt(near * 0.84, 0.44, 0.36),
          pt(near * 0.90, -0.22, 0.32),
          pt(near * 0.78, -0.88, 0.40),
          pt(0.04 * far, -1.08, 0.60),
          pt(far * 0.76, -0.90, 0.58),
          pt(far * 0.88, -0.20, 0.66),
          pt(far * 0.80, 0.42, 0.68),
          pt(far * 0.54, chinY + 0.22, 0.68),
          pt(far * 0.78, chinY + 0.32, 0.62),
          pt(far * 1.02, 0.48, 0.56),
          pt(far * 1.08, -0.18, 0.58),
          pt(far * 0.96, -0.98, 0.48),
          pt(0.04 * far, -1.28, 0.26),
          pt(near * 0.92, -1.16, -0.02),
          pt(near * 1.22, -0.20, -0.14),
          pt(near * 1.16, 0.54, 0.10),
          pt(near * 0.88, chinY + 0.34, 0.28),
        ], 2);
        const collarLapelL = roundClosed([
          pt(-0.74, chinY + 0.18, 0.44),
          pt(-0.04, chinY + 0.26, 0.76),
          pt(-0.08, chinY + 0.48, 0.72),
          pt(-0.84, chinY + 0.42, 0.38),
        ], 1.6);
        const collarLapelR = roundClosed([
          pt(0.74, chinY + 0.18, 0.44),
          pt(0.04, chinY + 0.26, 0.76),
          pt(0.08, chinY + 0.48, 0.72),
          pt(0.84, chinY + 0.42, 0.38),
        ], 1.6);
        s.sculpt({
          parts: [{ points: visorArch }, { points: collarLapelL }, { points: collarLapelR }],
          light: opts.light ?? lightAngleDeg,
          shadow: hShad,
          shadow2: hDeep,
          waterEdge: 0.32,
          ink: { color: hInk, width: Math.max(0.95, R * 0.024), role: 'cloth', colorTrace: 0.78 },
        }, (hc) => {
          hc.fill([[cx - R * 2.2, cy - R * 2.0], [cx + R * 2.2, cy - R * 2.0], [cx + R * 2.2, cy + R * 2.2], [cx - R * 2.2, cy + R * 2.2]], {
            color: hCol, to: s.mix(hCol, hShad, 0.28), angle: lightAngleDeg, mura: 0.10,
          });
        });
        const topBrim = roundOpen([
          pt(near * 0.74, -0.86, 0.40),
          pt(0, -1.07, 0.61),
          pt(far * 0.72, -0.88, 0.58),
        ], 2);
        s.stroke(topBrim, { width: Math.max(1.4, R * 0.038), color: hRim, opacity: 0.42, taper: [0.2, 1.0, 0.2] });
      }

      const bPad = R * 1.48;
      const faceBox = [
        Math.round(clamp(cx - bPad, 0, W - 1)),
        Math.round(clamp(cy - bPad, 0, H - 1)),
        Math.round(clamp(bPad * 2, 16, W)),
        Math.round(clamp(bPad * 2.1, 16, H)),
      ];
      if (Array.isArray(s._faceBoxes) && headH >= 28) s._faceBoxes.push(faceBox);

      return {
        center: [cx, cy],
        height: headH,
        radius: R,
        yaw: yawDeg,
        pitch: pitchDeg,
        facing: faceDir,
        hoodUp,
        crown: pt(0, -1.18, 0.06),
        brow: pt(0, eyeY - 0.2, 0.92),
        eyeL: [pEyeL.x, pEyeL.y],
        eyeR: [pEyeR.x, pEyeR.y],
        nose: pNose,
        chin: pt(0, chinY, 0.92),
        earL: [pEarL.x, pEarL.y],
        earR: [pEarR.x, pEarR.y],
        neckTop,
        neckBase,
        box: faceBox,
        proj: pt,
      };
    }

    return {
      hand,
      head,
      headFrame,
      normAngle,
      resolveLightDir,
      smoothClosedPts: roundClosed,
      smoothOpenPts: roundOpen,
      sickleLockPoly,
      solveArm2,
    };
  }
