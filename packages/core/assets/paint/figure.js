// Favilla paint engine — articulated anime figure, portrait/bust framing, 3/4 gait, 2-tier cel drapery & umbrellas.
// Head, hair translucency (`前髪肌透け`), jewel eyes & hands live in `head.js` (`createHeads`).

  function createFigures({ W, H, seed }) {
    const rad = (deg) => ((Number(deg) || 0) * Math.PI) / 180;
    const hd = createHeads({ W, H, seed });
    const { normAngle } = hd;
    const hand = (s, opts) => hd.hand(s, opts);
    const head = (s, opts) => hd.head(s, opts, true);

    function solveTwoBoneIK(root, target, L1, L2, bendSign = 1) {
      const max = (L1 + L2) * 0.985;
      const result = solveTwoBone2D(root, target, L1, L2, bendSign, Math.abs(L1-L2)+1.5, max);
      if (Math.hypot(target[0]-root[0], target[1]-root[1]) <= max) result.end = target.slice(0, 2);
      return result;
    }

    function solveArmIK(root, target, L1, L2, preferCenterX = null, elbowUp = false) {
      const dist = Math.hypot(target[0] - root[0], target[1] - root[1]);
      const fullSpan = L1 + L2;
      if (!elbowUp && dist < fullSpan * 0.72) {
        // True 3D foreshortened chest/umbrella/letter pose ([img-130], [img-182]): elbow drops downward beside ribs, forearm foreshortens toward camera!
        const outSgn = preferCenterX !== null ? (root[0] >= preferCenterX ? 1 : -1) : 1;
        const dropY = Math.max(root[1] + L1 * 0.62, target[1] + L2 * 0.20);
        const latX = root[0] * 0.74 + target[0] * 0.26 + outSgn * L1 * 0.14;
        return { mid: [latX, dropY], end: [target[0], target[1]] };
      }
      const foreshorten = dist < fullSpan * 0.82 ? clamp(0.68 + 0.32 * (dist / Math.max(1, fullSpan * 0.82)), 0.68, 1.0) : 1.0;
      const eL1 = L1 * foreshorten;
      const eL2 = L2 * foreshorten;
      const a = solveTwoBoneIK(root, target, eL1, eL2, 1);
      const b = solveTwoBoneIK(root, target, eL1, eL2, -1);
      if (elbowUp) return a.mid[1] <= b.mid[1] ? a : b;
      const score = (cand) => cand.mid[1] + (preferCenterX !== null ? Math.abs(cand.mid[0] - preferCenterX) * 0.16 : 0);
      return score(a) >= score(b) ? a : b;
    }

    function polyBounds(pts) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of pts) {
        if (!q) continue;
        if (q[0] < x0) x0 = q[0];
        if (q[0] > x1) x1 = q[0];
        if (q[1] < y0) y0 = q[1];
        if (q[1] > y1) y1 = q[1];
      }
      return x0 < Infinity ? [x0, y0, x1, y1] : [0, 0, W, H];
    }

    /** Translucent vinyl, sky-lined (`skyInside: true`), or fabric dome umbrella (`s.umbrella(opts)`). */
    function umbrella(s, opts = {}) {
      const part = String(opts.part ?? 'both').toLowerCase();
      const grip = Array.isArray(opts.grip ?? opts.handle) ? (opts.grip ?? opts.handle).map(Number) : null;
      const radius = Math.max(18, Number(opts.radius ?? opts.size ?? 105));
      const tiltDeg = clamp(Number(opts.tilt ?? -14), -65, 65);
      const tiltA = rad(tiltDeg);
      const ux = Math.sin(tiltA), uy = -Math.cos(tiltA);
      const px = Math.cos(tiltA), py = Math.sin(tiltA);
      const shaftLen = Number(opts.shaftLength ?? radius * 1.12);

      const canopyCenter = Array.isArray(opts.at ?? opts.center)
        ? (opts.at ?? opts.center).map(Number)
        : grip ? [grip[0] + ux * shaftLen * 0.76, grip[1] + uy * shaftLen * 0.76] : [W * 0.5, H * 0.28];
      const handlePt = grip ?? [canopyCenter[0] - ux * shaftLen * 0.76, canopyCenter[1] - uy * shaftLen * 0.76];
      const crownPt = [canopyCenter[0] + ux * radius * 0.50, canopyCenter[1] + uy * radius * 0.50];
      const ferruleTip = [crownPt[0] + ux * radius * 0.11, crownPt[1] + uy * radius * 0.11];

      const skyInside = !!opts.skyInside;
      const isClear = !skyInside && opts.clear !== false && opts.transparent !== false && !opts.color;
      const baseCol = opts.color ?? (skyInside ? '#539ae3' : '#dfeef9');
      const rimCol = opts.rim ?? '#ffffff';
      const ribCol = opts.ribColor ?? (isClear || skyInside ? '#eef6fd' : s.mix(baseCol, '#1f2838', 0.45));
      const openAspect = clamp(Number(opts.open ?? opts.pitch ?? 0.26), 0.08, 0.52);

      const panels = clamp(Math.round(Number(opts.panels ?? 7)), 5, 10);
      const ribTips = [];
      for (let i = 0; i <= panels; i++) {
        const u = (i / panels) * 2 - 1;
        const arch = Math.sqrt(Math.max(0, 1 - u * u));
        ribTips.push([
          canopyCenter[0] + px * u * radius - ux * arch * radius * openAspect,
          canopyCenter[1] + py * u * radius - uy * arch * radius * openAspect,
        ]);
      }

      if (part !== 'shaft') {
        const domeOutline = [];
        for (let k = 0; k <= 22; k++) {
          const u = -1 + (k / 22) * 2;
          const domeH = Math.sqrt(Math.max(0, 1 - u * u)) * 0.54;
          domeOutline.push([canopyCenter[0] + px * u * radius + ux * domeH * radius, canopyCenter[1] + py * u * radius + uy * domeH * radius]);
        }
        const scallopRim = [];
        for (let i = panels; i >= 0; i--) {
          scallopRim.push(ribTips[i]);
          if (i > 0) {
            const a = ribTips[i], b = ribTips[i - 1];
            scallopRim.push([(a[0] + b[0]) * 0.5 + ux * radius * 0.036, (a[1] + b[1]) * 0.5 + uy * radius * 0.036]);
          }
        }
        const canopyPoly = [...domeOutline, ...scallopRim];

        s.clip(canopyPoly, (uc) => {
          if (skyInside) {
            uc.fill(canopyPoly, { color: '#397fd6', to: '#9ed2fa', angle: 90, opacity: Number(opts.opacity ?? 0.94), mura: 0.08 });
            for (const [cu, cv, cw, ch] of [[-0.42, 0.22, 0.28, 0.11], [0.22, 0.28, 0.32, 0.12], [-0.05, 0.08, 0.24, 0.09]]) {
              const cp = [canopyCenter[0] + px * cu * radius + ux * cv * radius, canopyCenter[1] + py * cu * radius + uy * cv * radius];
              uc.cloud(cp, [radius * cw, radius * ch], { light: [crownPt[0], crownPt[1] - radius], lit: '#ffffff', color: '#eef7ff', belly: '#b9daf6', translucency: 0.5, wisps: 0.35, opacity: 0.88 });
            }
          } else if (isClear) {
            uc.fill(canopyPoly, { color: baseCol, to: '#ffffff', opacity: Number(opts.opacity ?? 0.34) });
            uc.glaze({ at: [crownPt[0] - px * radius * 0.24, crownPt[1] - uy * radius * 0.14], radius: [radius * 0.56, radius * 0.28], color: '#ffffff', strength: 0.42, blend: 'screen' });
          } else {
            uc.fill(canopyPoly, { color: s.mix(baseCol, '#ffffff', 0.18), to: s.mix(baseCol, '#1d2436', 0.34), mura: 0.14, opacity: Number(opts.opacity ?? 0.96) });
          }
          for (let i = 0; i <= panels; i++) {
            const tip = ribTips[i];
            const mid = [(crownPt[0] + tip[0]) * 0.5 + ux * radius * 0.12, (crownPt[1] + tip[1]) * 0.5 + uy * radius * 0.12];
            uc.stroke(sampleOpen([crownPt, mid, tip], 2.5), { width: Math.max(0.9, radius * 0.012), color: ribCol, opacity: isClear ? 0.68 : 0.48 });
          }
          if (opts.drops !== false) {
            const rDrop = rng(((seed * 2654435761) ^ Math.round(canopyCenter[0] * 97)) >>> 0);
            const dCount = Number(opts.drops ?? 14);
            for (let d = 0; d < dCount; d++) {
              const u = (rDrop() - 0.5) * 1.72;
              const v = rDrop() * 0.42;
              const dx = canopyCenter[0] + px * u * radius + ux * v * radius;
              const dy = canopyCenter[1] + py * u * radius + uy * v * radius;
              uc.fill({ ellipse: [dx, dy, 1.3 + rDrop() * 1.4, 1.9 + rDrop() * 1.8, tiltA] }, { color: '#ffffff', opacity: 0.62, crisp: true });
            }
          }
        });
        s.stroke(domeOutline, { width: Math.max(1.4, radius * 0.018), color: isClear ? rimCol : s.mix(baseCol, '#1a2030', 0.55), opacity: isClear ? 0.85 : 0.9 });
        s.stroke(scallopRim, { width: Math.max(1.3, radius * 0.017), color: isClear || skyInside ? rimCol : s.mix(baseCol, '#1a2030', 0.5), opacity: 0.86 });
        s.stroke([crownPt, ferruleTip], { width: Math.max(2.0, radius * 0.024), color: '#d6dde6' });
      }

      if (part !== 'canopy') {
        s.stroke([crownPt, handlePt], { width: Math.max(1.8, radius * 0.022), color: opts.shaftColor ?? '#cfd8e3' });
        const hCol = opts.handleColor ?? '#e6dfd3';
        const hookEnd = [handlePt[0] - ux * radius * 0.10 + px * radius * 0.07, handlePt[1] - uy * radius * 0.10 + py * radius * 0.07];
        const hookTip = [handlePt[0] - ux * radius * 0.03 + px * radius * 0.12, handlePt[1] - uy * radius * 0.03 + py * radius * 0.12];
        s.stroke(sampleOpen([handlePt, [handlePt[0] - ux * radius * 0.09, handlePt[1] - uy * radius * 0.09], hookEnd, hookTip], 1.8), {
          width: Math.max(2.8, radius * 0.034), color: hCol,
        });
      }

      return { center: canopyCenter, crown: crownPt, grip: handlePt, radius, tilt: tiltDeg };
    }
    /**
     * Proportional Poseable Anime Character, Portrait Bust & Garment Solver (`s.figure(opts)` / `s.bust(opts)`):
     * Supports full-body (`feet`) AND close-up portrait framing (`crop: "bust"|"waist"|"thigh"` or `waist`/`chest`/`hips`),
     * 3/4 foreshortened gait, gastrocnemius-to-Achilles leg curves, 2-tier `1影`/`2影` + `水彩境界` drapery, recessed cuffs & wings.
     */
    function figure(s, opts = {}) {
      const preset = String(opts.pose?.preset ?? opts.pose ?? '').toLowerCase();
      if (opts.part === 'far' || opts.part === 'near' || opts.seat != null || /^(sit|straddle|ride|leap|jump|float|kneel|recline)$/.test(preset)) {
        const rig = s.rig(opts);
        if (opts.part === 'far') rig.drawFar(opts);
        else if (opts.part === 'near') rig.drawNear(opts);
        else rig.drawAll(opts);
        return rig;
      }
      const rawCrop = String(opts.crop ?? (opts.waist ? 'waist' : opts.chest ? 'bust' : opts.hips ? 'hips' : 'full')).toLowerCase();
      const isCropped = rawCrop !== 'full' && rawCrop !== 'none' && !Array.isArray(opts.feet);
      const build = String(opts.build ?? opts.age ?? 'youth').toLowerCase();
      const isChild = build === 'child' || build === 'kid';
      const isHeroic = build === 'heroic' || build === 'tall' || build === 'warrior';
      const heads = clamp(Number(opts.heads ?? (isChild ? 5.6 : isHeroic ? 7.5 : 6.6)), 4.2, 8.5);

      const hInput = Number(opts.fullHeight ?? opts.height ?? (isCropped ? 460 : 320));
      let Hpx;
      if (opts.headHeight) {
        Hpx = Math.max(24, Number(opts.headHeight) * heads);
      } else if (isCropped && !opts.fullHeight && hInput <= H * 0.86) {
        const visHeads = rawCrop === 'bust' || rawCrop === 'chest' ? 2.45 : rawCrop === 'waist' ? 3.20 : rawCrop === 'hips' ? 3.75 : 4.55;
        Hpx = Math.max(60, hInput * (heads / visHeads));
      } else {
        Hpx = Math.max(16, hInput);
      }

      const yawDeg = normAngle(opts.yaw, opts.facing !== undefined && Number(opts.facing) < 0 ? -22 : 20, 62, 82);
      const facing = yawDeg >= 0 ? 1 : -1;
      const posePreset = typeof opts.pose === 'string' ? opts.pose.toLowerCase() : String(opts.pose?.preset ?? 'stand').toLowerCase();
      const poseObj = opts.pose && typeof opts.pose === 'object' ? opts.pose : {};
      const isCrouch = posePreset === 'crouch' || posePreset === 'squat';

      // Resolve virtual `feet` cleanly whether anchored by `feet`, `waist`, `hips`, `chest`, `headAt`, or `at`!
      const standH = isCrouch ? Hpx * 1.28 : Hpx;
      const headH = standH / heads;
      const neckLen = headH * 0.28;
      const torsoLen = headH * clamp(heads * 0.31, 1.45, 2.35);
      const legLen = Math.max(headH * 1.6, standH - headH - neckLen - torsoLen);
      let feet;
      if (Array.isArray(opts.feet)) {
        feet = opts.feet.map(Number);
      } else if (Array.isArray(opts.hips)) {
        feet = [Number(opts.hips[0]), Number(opts.hips[1]) + legLen + headH * 0.22];
      } else if (Array.isArray(opts.waist)) {
        feet = [Number(opts.waist[0]), Number(opts.waist[1]) + torsoLen * 0.44 + legLen + headH * 0.22];
      } else if (Array.isArray(opts.chest)) {
        feet = [Number(opts.chest[0]), Number(opts.chest[1]) + torsoLen + legLen + headH * 0.22];
      } else if (Array.isArray(opts.headAt)) {
        feet = [Number(opts.headAt[0]), Number(opts.headAt[1]) + headH * 0.52 + neckLen + torsoLen + legLen];
      } else if (isCropped && Array.isArray(opts.at)) {
        const anchorOffset = rawCrop === 'bust' || rawCrop === 'chest'
          ? torsoLen * 0.72 + legLen
          : rawCrop === 'waist' ? torsoLen * 0.36 + legLen : legLen * 0.68;
        feet = [Number(opts.at[0]), Number(opts.at[1]) + anchorOffset];
      } else {
        feet = Array.isArray(opts.at) ? opts.at.map(Number) : [W * 0.5, H * 0.82];
      }

      const outfit = opts.outfit && typeof opts.outfit === 'object'
        ? opts.outfit
        : { kind: typeof opts.outfit === 'string' ? opts.outfit : (opts.coat ? 'coat' : opts.raincoat ? 'raincoat' : opts.cloak ? 'cloak' : opts.bodice || opts.dress ? 'bodice' : 'coat') };
      const topSpec = outfit.raincoat ?? outfit.coat ?? outfit.cloak ?? outfit.jacket ?? outfit.tunic ?? outfit.bodice ?? outfit.dress ?? outfit.top ?? null;
      const topObj = topSpec && typeof topSpec === 'object' ? topSpec : (typeof topSpec === 'string' ? { color: topSpec } : {});
      const inferredKind = outfit.raincoat ? 'raincoat' : outfit.cloak ? 'cloak' : outfit.bodice || outfit.dress ? 'bodice' : outfit.tunic ? 'tunic' : outfit.jacket ? 'jacket' : 'coat';
      const garmentKind = String(outfit.kind ?? inferredKind).toLowerCase();
      const coatCol = topObj.color ?? outfit.color ?? opts.silhouette ?? opts.color ?? (garmentKind === 'raincoat' ? '#f4be2a' : garmentKind === 'bodice' ? '#364468' : '#2f3d58');
      const coatShad = topObj.shadow ?? outfit.shadow ?? opts.shadow ?? s.mix(coatCol, '#1c233d', 0.40);
      const coatDeep = topObj.shadow2 ?? outfit.shadow2 ?? s.mix(coatShad, '#27244a', 0.40);
      const coatSss = s.mix(coatCol, '#e88b72', 0.34);
      const coatTrim = topObj.trim ?? outfit.trim ?? null;
      const coatInk = outfit.ink ?? s.mix(coatShad, '#1a182c', 0.56);
      const shortsSpec = outfit.shorts ?? null;
      const shortsObj = shortsSpec && typeof shortsSpec === 'object' ? shortsSpec : (typeof shortsSpec === 'string' ? { color: shortsSpec } : null);
      const pantsSpec = outfit.pants ?? outfit.legs ?? null;
      const pantsCol = shortsObj ? (shortsObj.color ?? '#435874') : (typeof pantsSpec === 'string' ? pantsSpec : (pantsSpec?.color ?? (opts.silhouette ?? '#2a3347')));
      const socksCol = typeof outfit.socks === 'string' ? outfit.socks : (outfit.socks?.color ?? null);
      const shoeSpec = outfit.sneakers ?? outfit.boots ?? outfit.shoes ?? null;
      const shoeObj = shoeSpec && typeof shoeSpec === 'object' ? shoeSpec : (typeof shoeSpec === 'string' ? { color: shoeSpec } : {});
      const isSneaker = !!outfit.sneakers || shoeObj.soleShow;
      const bootCol = shoeObj.color ?? (opts.silhouette ?? (garmentKind === 'raincoat' && !shortsObj ? '#e8ac20' : '#2c2628'));
      const soleCol = shoeObj.sole ?? '#e6ebf2';
      const skin = opts.skin ?? opts.head?.skin ?? '#fde9df';
      const skinShad = opts.head?.shadow ?? s.mix(skin, '#d6988e', 0.40);

      if (!isCropped && opts.groundShadow !== false && feet[1] <= H + 24) {
        const sw = Math.max(6, Hpx * (isCrouch ? 0.26 : 0.18));
        const sh = Math.max(2.2, sw * 0.22);
        s.fill({ ellipse: [feet[0], feet[1] + 1, sw, sh, 0] }, {
          color: opts.groundShadowColor ?? '#1a2234',
          opacity: Number(opts.groundShadowOpacity ?? 0.46),
          softEdge: Math.max(2, sw * 0.25),
          crisp: true,
        });
      }
      if (!isCropped && (opts.wet || opts.reflection) && feet[1] <= H + 12) {
        const refH = Hpx * (isCrouch ? 0.34 : 0.40);
        const refW = Hpx * 0.15;
        s.fill([
          [feet[0] - refW * 0.72, feet[1] + 2],
          [feet[0] + refW * 0.72, feet[1] + 2],
          [feet[0] + refW * 0.46, feet[1] + refH],
          [feet[0] - refW * 0.46, feet[1] + refH],
        ], { color: coatCol, to: bootCol, opacity: 0.28, softEdge: Math.max(3, refW * 0.35), crisp: true });
      }

      // Miniature distant hero silhouette LOD (`height < 52px`)
      if (Hpx < 52 && !isCropped) {
        const topY = feet[1] - Hpx;
        const cx = feet[0];
        const shW = Hpx * 0.14;
        const hemW = Hpx * (garmentKind === 'cloak' || garmentKind === 'coat' || opts.cape ? 0.22 : 0.13);
        const wind = Number(opts.wind ?? facing * -0.3) * Hpx * 0.24;
        s.stroke([[cx - shW * 0.35, feet[1] - Hpx * 0.36], [cx - shW * 0.42, feet[1]]], { width: Math.max(1.5, Hpx * 0.055), color: pantsCol });
        s.stroke([[cx + shW * 0.32, feet[1] - Hpx * 0.36], [cx + shW * 0.45, feet[1]]], { width: Math.max(1.5, Hpx * 0.055), color: pantsCol });
        const bodyPoly = sampleClosed([
          [cx - shW * 0.85, topY + headH * 1.15],
          [cx + shW * 0.85, topY + headH * 1.15],
          [cx + hemW + Math.max(0, wind), feet[1] - Hpx * 0.22],
          [cx - hemW + Math.min(0, wind), feet[1] - Hpx * 0.20],
        ], 1.8);
        s.fill(bodyPoly, { color: coatCol, to: coatShad });
        if (opts.cape) {
          const capeCol = typeof opts.cape === 'string' ? opts.cape : '#edf3fa';
          s.ribbon([[cx, topY + headH * 1.2], [cx + wind * 0.9, topY + Hpx * 0.48], [cx + wind * 1.8, topY + Hpx * 0.76]], { width0: shW * 1.3, width1: shW * 2.2, color: capeCol, opacity: 0.92 });
        }
        s.fill({ circle: [cx + facing * headH * 0.06, topY + headH * 0.55, headH * 0.48] }, { color: coatCol });
        if (opts.rim) {
          s.stroke([[cx + facing * headH * 0.48, topY + headH * 0.2], [cx + facing * shW * 0.9, topY + headH * 1.2], [cx + facing * hemW, feet[1] - Hpx * 0.22]], { width: 1.2, color: opts.rim, opacity: 0.85 });
        }
        const miniFeet = Object.assign([feet[0], feet[1]], { l: [cx - shW * 0.42, feet[1]], r: [cx + shW * 0.45, feet[1]] });
        return {
          feet: miniFeet, head: { center: [cx, topY + headH * 0.55], height: headH },
          lHand: [cx - shW, topY + Hpx * 0.46], rHand: [cx + shW, topY + Hpx * 0.46],
          hands: { l: [cx - shW, topY + Hpx * 0.46], r: [cx + shW, topY + Hpx * 0.46] },
          lFoot: miniFeet.l, rFoot: miniFeet.r,
          box: [Math.round(cx - hemW * 1.4), Math.round(topY), Math.round(hemW * 2.8), Math.round(Hpx + 4)],
        };
      }

      const thighLen = legLen * 0.50;
      const shinLen = legLen * 0.50;
      const upperArm = torsoLen * 0.54;
      const foreArm = torsoLen * 0.50;
      const turnCos = clamp(Math.cos(rad(yawDeg) * 0.72), 0.38, 1.0);
      const shHalf = headH * (isChild ? 0.55 : isHeroic ? 0.80 : 0.65) * (0.72 + 0.28 * turnCos);
      const hipHalf = shHalf * 0.72;
      const leanRaw = poseObj.lean ?? opts.lean;
      const leanDeg = (leanRaw !== undefined ? normAngle(leanRaw, 3, 42, 35) : (isCrouch ? 24 : posePreset === 'walk' ? 5 : 2)) * (leanRaw !== undefined ? 1 : facing);
      const leanR = rad(leanDeg);
      let pelvis, hipL, hipR, kneeL, ankleL, kneeR, ankleR;
      if (isCrouch) {
        ankleL = [feet[0] - facing * headH * 0.26, feet[1] - headH * 0.20];
        ankleR = [feet[0] + facing * headH * 0.32, feet[1] - headH * 0.18];
        pelvis = [feet[0] - facing * headH * 0.52, feet[1] - shinLen * 0.92];
        hipL = [pelvis[0] - headH * 0.14, pelvis[1]];
        hipR = [pelvis[0] + headH * 0.14, pelvis[1]];
        kneeL = [feet[0] + facing * headH * 0.34, feet[1] - shinLen * 0.96];
        kneeR = [feet[0] + facing * headH * 0.56, feet[1] - shinLen * 0.88];
      } else {
        // 3/4 depth-foreshortened gait (`自然な斜め歩き` like [img-183] — stance leg vertical under COG, trailing leg tucked & lifted!)
        const rawStride = poseObj.stride !== undefined ? Number(poseObj.stride) : (posePreset === 'walk' ? 12 : 4);
        const stride = Math.abs((Math.abs(rawStride) > 0 && Math.abs(rawStride) <= 1.2) ? rawStride * 32 : rawStride);
        const bouncePx = Number(poseObj.bounce ?? 0) * headH * 0.28;
        // `L` is viewer-left hip (`-hipSep`), `R` is viewer-right hip (`+hipSep`).
        // Near stance leg (`L` when `facing > 0`, `R` when `facing < 0`) plants cleanly under COG; far trailing leg steps back & lifts!
        const lIsStance = facing > 0;
        const stanceThigh = facing * (posePreset === 'walk' ? 4 : 2);
        const stanceShin = -facing * (posePreset === 'walk' ? 2 : 1);
        const trailThigh = -facing * (posePreset === 'walk' ? stride * 0.36 : stride * 0.35);
        const trailShin = -facing * (posePreset === 'walk' ? stride * 0.95 : stride * 0.30);
        const lThighA = rad(Number(poseObj.lThigh ?? (lIsStance ? stanceThigh : trailThigh)));
        const lShinA = rad(Number(poseObj.lShin ?? (lIsStance ? stanceShin : trailShin)));
        const rThighA = rad(Number(poseObj.rThigh ?? (lIsStance ? trailThigh : stanceThigh)));
        const rShinA = rad(Number(poseObj.rShin ?? (lIsStance ? trailShin : stanceShin)));
        const lShinScale = (posePreset === 'walk' && !lIsStance) ? 0.88 : 1.0;
        const rShinScale = (posePreset === 'walk' && lIsStance) ? 0.88 : 1.0;
        const hipSep = hipHalf * (posePreset === 'walk' ? 0.26 : 0.40);
        const rawHipL = [-hipSep, 0];
        const rawHipR = [hipSep, 0];
        const rawKneeL = [rawHipL[0] + Math.sin(lThighA) * thighLen, rawHipL[1] + Math.cos(lThighA) * thighLen];
        const rawAnkL = [rawKneeL[0] + Math.sin(lShinA) * shinLen * lShinScale, rawKneeL[1] + Math.cos(lShinA) * shinLen * lShinScale];
        const rawKneeR = [rawHipR[0] + Math.sin(rThighA) * thighLen, rawHipR[1] + Math.cos(rThighA) * thighLen];
        const rawAnkR = [rawKneeR[0] + Math.sin(rShinA) * shinLen * rShinScale, rawKneeR[1] + Math.cos(rShinA) * shinLen * rShinScale];
        const bootH = headH * 0.22;
        const lowY = Math.max(rawAnkL[1], rawAnkR[1]) + bootH;
        const stanceAnkX = lIsStance ? rawAnkL[0] : rawAnkR[0];
        const midX = posePreset === 'walk' ? (stanceAnkX * 0.72 + (rawAnkL[0] + rawAnkR[0]) * 0.14) : (rawAnkL[0] + rawAnkR[0]) * 0.5;
        const sx = feet[0] - midX, sy = feet[1] - lowY - bouncePx;
        pelvis = [sx, sy];
        hipL = [rawHipL[0] + sx, rawHipL[1] + sy];
        hipR = [rawHipR[0] + sx, rawHipR[1] + sy];
        kneeL = [rawKneeL[0] + sx, rawKneeL[1] + sy];
        ankleL = [rawAnkL[0] + sx, rawAnkL[1] + sy];
        kneeR = [rawKneeR[0] + sx, rawKneeR[1] + sy];
        ankleR = [rawAnkR[0] + sx, rawAnkR[1] + sy];
      }

      const waist = [pelvis[0] + Math.sin(leanR * 0.65) * torsoLen * 0.44, pelvis[1] - Math.cos(leanR * 0.65) * torsoLen * 0.44];
      const chest = [pelvis[0] + Math.sin(leanR) * torsoLen, pelvis[1] - Math.cos(leanR) * torsoLen];
      const neckAt = [chest[0] + Math.sin(leanR * 0.7) * neckLen * 0.45, chest[1] - Math.cos(leanR * 0.7) * neckLen * 0.45];

      const shoulderNear = [chest[0] - facing * shHalf, chest[1] + headH * 0.14];
      const shoulderFar = [chest[0] + facing * shHalf * 0.88, chest[1] + headH * 0.12];
      const shScreenL = facing > 0 ? shoulderNear : shoulderFar;
      const shScreenR = facing > 0 ? shoulderFar : shoulderNear;
      const umbCfg = opts.umbrella && typeof opts.umbrella === 'object' ? opts.umbrella : (opts.umbrella ? {} : null);
      let rawLHand = poseObj.lHand ?? opts.lHand ?? poseObj.lArm;
      let rawRHand = poseObj.rHand ?? opts.rHand ?? poseObj.rArm;
      let umbGrip = null;
      if (umbCfg) {
        const defGrip = [chest[0] + facing * shHalf * 0.82, chest[1] + headH * 0.34];
        const givenGrip = Array.isArray(umbCfg.grip) ? umbCfg.grip.map(Number) : null;
        umbGrip = (givenGrip && givenGrip[1] >= neckAt[1] + headH * 0.14) ? givenGrip : defGrip;
        rawRHand = umbGrip;
      }
      const bothHandPts = Array.isArray(rawLHand) && rawLHand.length >= 2 && Array.isArray(rawRHand) && rawRHand.length >= 2;
      const singleRightOnL = Array.isArray(rawLHand) && !Array.isArray(rawRHand) && Number(rawLHand[0]) > chest[0] + headH * 0.12;
      const singleLeftOnR = Array.isArray(rawRHand) && !Array.isArray(rawLHand) && Number(rawRHand[0]) < chest[0] - headH * 0.12;
      const swapSides = (bothHandPts && Number(rawLHand[0]) > Number(rawRHand[0]) + headH * 0.14) || singleRightOnL || singleLeftOnR;
      const lShoulder = swapSides ? shScreenR : shScreenL;
      const rShoulder = swapSides ? shScreenL : shScreenR;

      const solveArm = (sh, targetOrAng, outSgn, defUpper, defFore) => {
        if (Array.isArray(targetOrAng) && targetOrAng.length >= 2) {
          return solveArmIK(sh, targetOrAng.map(Number), upperArm, foreArm, chest[0], !!poseObj.elbowUp);
        }
        const a1 = rad(Number(targetOrAng?.upper ?? (outSgn * defUpper)));
        const a2 = rad(Number(targetOrAng?.fore ?? (outSgn * defFore)));
        const mid = [sh[0] + Math.sin(a1) * upperArm, sh[1] + Math.cos(a1) * upperArm];
        const end = [mid[0] + Math.sin(a2) * foreArm, mid[1] + Math.cos(a2) * foreArm];
        return { mid, end };
      };

      const lOutSgn = lShoulder[0] <= chest[0] ? -1 : 1;
      const rOutSgn = rShoulder[0] >= chest[0] ? 1 : -1;
      const lArmIK = solveArm(lShoulder, rawLHand, lOutSgn, isCrouch ? 16 : 12, isCrouch ? 36 : 7);
      const rArmIK = solveArm(rShoulder, rawRHand, rOutSgn, isCrouch ? 24 : (posePreset === 'reach' || posePreset === 'umbrella' ? 24 : 13), isCrouch ? 52 : (posePreset === 'reach' || posePreset === 'umbrella' ? 68 : 8));
      const lArmObj = { sh: lShoulder, el: lArmIK.mid, wr: lArmIK.end, pose: opts.lHandPose ?? (rawLHand ? 'grip' : 'rest'), side: lShoulder === shScreenL ? -1 : 1 };
      const rArmObj = { sh: rShoulder, el: rArmIK.mid, wr: rArmIK.end, pose: opts.rHandPose ?? (rawRHand ? 'grip' : 'rest'), side: rShoulder === shScreenL ? -1 : 1 };
      const farArm = lShoulder === shoulderFar ? lArmObj : rArmObj;
      const nearArm = lShoulder === shoulderFar ? rArmObj : lArmObj;

      // 0. Tilted Umbrella Canopy BEHIND Head & Shoulders
      if (umbCfg && umbGrip) {
        umbrella(s, { radius: Hpx * 0.46, tilt: -facing * 8, ...umbCfg, grip: umbGrip, part: 'canopy' });
      }

      if (opts.cape) {
        const capeCfg = typeof opts.cape === 'string' ? { color: opts.cape } : opts.cape;
        const wind = Number(capeCfg.wind ?? opts.wind ?? -facing * 0.45) * Hpx * 0.34;
        s.ribbon([
          [chest[0], chest[1] + headH * 0.08],
          [waist[0] + wind * 0.45, waist[1] + headH * 0.35],
          [pelvis[0] + wind, Math.min(H + 40, feet[1] - Hpx * 0.14)],
        ], {
          width0: shHalf * 2.1, width1: shHalf * 3.4, wave: Hpx * 0.03,
          color: capeCfg.color ?? '#edf3fa', shadow: capeCfg.shadow ?? '#8b9db8', rim: capeCfg.rim,
        });
      }

      // Soft Painterly Multi-Tier Wings (`翼` — broad sweeping carpal arch + overlapping shingled primaries/secondaries like [img-128]/[img-149]!)
      const wingsSpec = opts.wings ?? outfit.wings;
      if (wingsSpec) {
        const wCfg = typeof wingsSpec === 'object' ? wingsSpec : {};
        const rawSpan = Number(wCfg.span ?? Hpx * 0.72);
        const halfSpan = rawSpan > headH * 2.2 ? rawSpan * 0.56 : rawSpan * 0.86;
        const wLift = Number(wCfg.lift ?? headH * 0.62);
        const wCol = wCfg.color ?? '#f6f8fd';
        const wShad = wCfg.shadow ?? '#bcc8e3';
        const wInk = s.mix(wShad, '#7d8ba8', 0.30);
        for (const sgn of [-1, 1]) {
          const rScale = sgn * facing > 0 ? 0.78 : 1.0;
          const root = [chest[0] + sgn * shHalf * 0.38, chest[1] + headH * 0.12];
          const carpal = [root[0] + sgn * halfSpan * 0.44 * rScale, root[1] - wLift * 1.15 - headH * 0.30];
          const tipEnd = [root[0] + sgn * halfSpan * 1.02 * rScale, root[1] - wLift * 0.65 + headH * 0.04];
          const archSpine = sampleOpen([root, carpal, tipEnd], 2.0);
          s.fan(archSpine, {
            tiers: [
              {
                count: 14, length: halfSpan * 0.78 * rScale, width: halfSpan * 0.195 * rScale,
                angleStart: sgn < 0 ? 124 : 56, angleEnd: sgn < 0 ? 192 : -12, bend: sgn * 0.18,
                color: wCol, shadow: wShad, lostTips: 0.44,
                ink: { color: wInk, width: Math.max(0.7, headH * 0.012), opacity: 0.30, colorTrace: 0.90 },
              },
              {
                count: 10, length: halfSpan * 0.52 * rScale, width: halfSpan * 0.20 * rScale,
                angleStart: sgn < 0 ? 128 : 52, angleEnd: sgn < 0 ? 186 : -6, bend: sgn * 0.14,
                color: s.mix(wCol, '#ffffff', 0.52), shadow: s.mix(wCol, wShad, 0.34), lostTips: 0.32, ink: false,
              },
            ],
          });
          // Continuous anatomical upper wing body (`上翼・雨覆塊`, [img-128]/[img-149]) uniting root->carpal->tip so feathers never float as detached sticks!
          const covPoly = sampleClosed([
            [root[0], root[1] - headH * 0.04],
            [carpal[0], carpal[1] - headH * 0.08],
            [tipEnd[0] * 0.92 + root[0] * 0.08, tipEnd[1] + headH * 0.04],
            [tipEnd[0] * 0.62 + root[0] * 0.38, carpal[1] + halfSpan * 0.34 * rScale],
            [carpal[0] * 0.58 + root[0] * 0.42, root[1] + halfSpan * 0.36 * rScale],
            [root[0], root[1] + headH * 0.32],
          ], 1.8);
          s.fill(covPoly, { color: '#ffffff', to: s.mix(wCol, wShad, 0.32), angle: 85, softEdge: Math.max(2.5, headH * 0.045), crisp: true });
        }
      }
      const gloveOpt = outfit.gloves ?? opts.gloves ?? null;
      const drawLowerBody = !(isCropped && (rawCrop === 'bust' || rawCrop === 'chest' || rawCrop === 'waist'));

      if (drawLowerBody) {
        const drawLegShinAndBoot = (hipPt, kn, ank, tint = 0, isFrontStep = false) => {
          const pCol = tint > 0 ? s.mix(pantsCol, '#141826', tint) : pantsCol;
          const pShad = s.mix(pCol, '#0e121e', 0.42);
          const bCol = tint > 0 ? s.mix(bootCol, '#282428', tint * 0.5) : bootCol;
          const bShad = s.mix(bCol, '#1c181e', 0.44);
          const bInk = s.mix(bShad, '#161214', 0.65);

          if (shortsObj) {
            const thighMid = [hipPt[0] * 0.52 + kn[0] * 0.48, hipPt[1] * 0.52 + kn[1] * 0.48];
            const shortEnd = [hipPt[0] * 0.28 + kn[0] * 0.72, hipPt[1] * 0.28 + kn[1] * 0.72];
            // Posterior gastrocnemius calf belly (`ふくらはぎの張り`) -> slender Achilles taper (`アキレス腱の絞り`, [img-183]!)
            const calfHigh = [kn[0] * 0.66 + ank[0] * 0.34 - facing * headH * 0.032, kn[1] * 0.66 + ank[1] * 0.34];
            const achilles = [kn[0] * 0.20 + ank[0] * 0.80 - facing * headH * 0.008, kn[1] * 0.20 + ank[1] * 0.80];
            s.sculpt({
              parts: [{
                tube: [
                  [thighMid[0], thighMid[1], headH * 0.148],
                  [kn[0], kn[1], headH * 0.122],
                  [calfHigh[0], calfHigh[1], headH * 0.140],
                  [achilles[0], achilles[1], headH * 0.092],
                  [ank[0], ank[1], headH * 0.082],
                ],
              }],
              light: opts.light ?? -55,
              shadow: skinShad,
              sss: s.mix(skin, '#f48678', 0.42),
              waterEdge: 0.28,
              ink: { color: s.mix(skinShad, '#4a2b28', 0.52), width: Math.max(0.88, headH * 0.019), role: 'skin', colorTrace: 0.78 },
            }, (l) => {
              l.fill([
                [Math.min(thighMid[0], kn[0], ank[0]) - headH, thighMid[1] - headH * 0.3],
                [Math.max(thighMid[0], kn[0], ank[0]) + headH, thighMid[1] - headH * 0.3],
                [Math.max(thighMid[0], kn[0], ank[0]) + headH, ank[1] + headH * 0.3],
                [Math.min(thighMid[0], kn[0], ank[0]) - headH, ank[1] + headH * 0.3],
              ], { color: tint > 0 ? s.mix(skin, skinShad, 0.28) : skin, to: s.mix(skin, skinShad, 0.16), mura: 0.06 });
              l.fill({ ellipse: [shortEnd[0], shortEnd[1] + headH * 0.055, headH * 0.17, headH * 0.075, 0] }, {
                color: s.mix(skinShad, '#9c6258', 0.44), opacity: 0.66, softEdge: 1.5, crisp: true,
              });
              l.glaze({ at: [kn[0] + facing * headH * 0.02, kn[1]], radius: [headH * 0.075, headH * 0.055], color: '#ec9682', strength: 0.24, blend: 'multiply' });
              if (socksCol) {
                const sockTopY = kn[1] * 0.28 + ank[1] * 0.72;
                l.fill([
                  [ank[0] - headH * 0.3, sockTopY],
                  [ank[0] + headH * 0.3, sockTopY],
                  [ank[0] + headH * 0.3, ank[1] + headH * 0.2],
                  [ank[0] - headH * 0.3, ank[1] + headH * 0.2],
                ], { color: socksCol, to: s.mix(socksCol, '#9aa8bc', 0.26) });
                l.stroke([[ank[0] - headH * 0.11, sockTopY], [ank[0] + headH * 0.11, sockTopY]], {
                  width: Math.max(0.85, headH * 0.017), color: s.mix(socksCol, '#5a687c', 0.45),
                });
              }
            });
          } else {
            const calfTrouser = [kn[0] * 0.60 + ank[0] * 0.40 - facing * headH * 0.018, kn[1] * 0.60 + ank[1] * 0.40];
            s.sculpt({
              parts: [{
                tube: [
                  [hipPt[0], hipPt[1], headH * 0.235],
                  [kn[0], kn[1], headH * 0.168],
                  [calfTrouser[0], calfTrouser[1], headH * 0.156],
                  [ank[0], ank[1], headH * 0.122],
                ],
              }],
              light: opts.light ?? -55,
              shadow: pShad,
              waterEdge: 0.30,
              ink: { color: coatInk, width: Math.max(0.95, headH * 0.020), role: 'cloth', colorTrace: 0.76 },
            }, (l) => {
              l.fill([
                [Math.min(hipPt[0], kn[0], ank[0]) - headH, Math.min(hipPt[1], kn[1], ank[1]) - headH],
                [Math.max(hipPt[0], kn[0], ank[0]) + headH, Math.min(hipPt[1], kn[1], ank[1]) - headH],
                [Math.max(hipPt[0], kn[0], ank[0]) + headH, Math.max(hipPt[1], kn[1], ank[1]) + headH],
                [Math.min(hipPt[0], kn[0], ank[0]) - headH, Math.max(hipPt[1], kn[1], ank[1]) + headH],
              ], { color: pCol, to: pShad, mura: 0.10 });
            });
          }

          if (rawCrop !== 'hips' && rawCrop !== 'thigh') {
            const soleY = Math.min(feet[1], ank[1] + headH * 0.22);
            const bootTopY = (garmentKind === 'raincoat' && !isSneaker) ? kn[1] * 0.46 + ank[1] * 0.54 : kn[1] * 0.13 + ank[1] * 0.87;
            const cuffX = kn[0] * 0.20 + ank[0] * 0.80;
            const bootW = headH * 0.138;
            const toeX = ank[0] + facing * headH * (isFrontStep && isSneaker ? 0.27 : 0.32);
            const heelX = ank[0] - facing * headH * 0.14;
            const bootPoly = sampleClosed([
              [cuffX - facing * bootW, bootTopY],
              [cuffX + facing * bootW, bootTopY],
              [ank[0] + facing * bootW * 0.92, ank[1] - headH * 0.03],
              [toeX, soleY - headH * 0.08],
              [toeX + facing * headH * 0.02, soleY],
              [heelX, soleY],
              [heelX - facing * headH * 0.02, ank[1] - headH * 0.02],
            ], 1.8);
            s.fill(bootPoly, { color: bCol, to: bShad, mura: 0.10 });
            if (isSneaker) {
              const toeCap = sampleClosed([
                [toeX - facing * headH * 0.11, soleY - headH * 0.085],
                [toeX + facing * headH * 0.02, soleY - headH * 0.058],
                [toeX + facing * headH * 0.02, soleY],
                [toeX - facing * headH * 0.12, soleY],
              ], 1.4);
              s.fill(toeCap, { color: soleCol, opacity: 0.94, crisp: true });
              s.stroke([[heelX, soleY - headH * 0.022], [toeX + facing * headH * 0.01, soleY - headH * 0.022]], {
                width: Math.max(2.1, headH * 0.048), color: soleCol,
              });
              const laceMidX = ank[0] + facing * headH * 0.10;
              for (const ly of [-0.08, -0.05]) {
                s.stroke([
                  [laceMidX - headH * 0.038, soleY + headH * ly],
                  [laceMidX + headH * 0.038, soleY + headH * (ly - 0.014)],
                ], { width: Math.max(0.85, headH * 0.019), color: soleCol, opacity: 0.92 });
              }
            }
            s.stroke(bootPoly, { width: Math.max(0.95, headH * 0.022), color: bInk, autoTrace: 0.68 });
          }
        };

        const legL = { hip: hipL, kn: kneeL, ank: ankleL };
        const legR = { hip: hipR, kn: kneeR, ank: ankleR };
        const farLeg = facing > 0 ? legR : legL;
        const nearLeg = facing > 0 ? legL : legR;
        drawLegShinAndBoot(farLeg.hip, farLeg.kn, farLeg.ank, 0.22, false);
        drawLegShinAndBoot(nearLeg.hip, nearLeg.kn, nearLeg.ank, 0, true);

        if (shortsObj) {
          const sShad = s.mix(pantsCol, '#0e121e', 0.44);
          const sDeep = s.mix(sShad, '#080a12', 0.45);
          const shortsInk = s.mix(sDeep, '#0a0c16', 0.68);
          const drawShortsLeg = (leg, isFar) => {
            const cEnd = [leg.hip[0] * 0.28 + leg.kn[0] * 0.72, leg.hip[1] * 0.28 + leg.kn[1] * 0.72];
            const dx = cEnd[0] - leg.hip[0], dy = cEnd[1] - leg.hip[1];
            const ll = Math.hypot(dx, dy) || 1;
            const nx = -dy / ll, ny = dx / ll;
            const wTop = headH * 0.235, wBot = headH * 0.215;
            const pTL = [leg.hip[0] - nx * wTop, pelvis[1] - headH * 0.06];
            const pTR = [leg.hip[0] + nx * wTop, pelvis[1] - headH * 0.06];
            const pBR = [cEnd[0] + nx * wBot, cEnd[1] + ny * wBot * 0.14];
            const pBL = [cEnd[0] - nx * wBot, cEnd[1] - ny * wBot * 0.14];
            const legQuad = Object.assign([pTL, pTR, pBR, pBL], { straight: true });
            s.fill(legQuad, { color: isFar ? s.mix(pantsCol, sShad, 0.55) : pantsCol, to: isFar ? sDeep : sShad, mura: 0.10 });
            const stOpts = { width: Math.max(0.95, headH * 0.019), color: shortsInk };
            s.stroke([pTL, pBL], stOpts);
            s.stroke([pBL, pBR], stOpts);
            s.stroke([pBR, pTR], stOpts);
            return cEnd;
          };
          const fEnd = drawShortsLeg(farLeg, true);
          const nEnd = drawShortsLeg(nearLeg, false);
          const seatBand = Object.assign([
            [pelvis[0] - hipHalf * 0.94, pelvis[1] - headH * 0.08],
            [pelvis[0] + hipHalf * 0.94, pelvis[1] - headH * 0.08],
            [pelvis[0] + hipHalf * 0.90, pelvis[1] + headH * 0.17],
            [pelvis[0] - hipHalf * 0.90, pelvis[1] + headH * 0.17],
          ], { straight: true });
          s.fill(seatBand, { color: pantsCol, to: sShad, mura: 0.08 });
          s.stroke([[pelvis[0] + facing * headH * 0.03, pelvis[1] + headH * 0.04], [(fEnd[0] + nEnd[0]) * 0.5, pelvis[1] + headH * 0.21]], {
            width: Math.max(0.95, headH * 0.019), color: shortsInk, opacity: 0.80,
          });
        }
      }
      // Unified Hood Resolution: merge `opts.hood` + `head.hood` + `outfit.hood` cleanly -> ZERO duplicate face halo!
      const headOpts = typeof opts.head === 'object' && opts.head ? opts.head : {};
      const rawOutfitHood = outfit.hood !== undefined ? outfit.hood : (garmentKind === 'raincoat' ? true : undefined);
      const rawHeadHood = opts.hood !== undefined ? opts.hood : headOpts.hood;
      let mergedHood = null;
      if (rawHeadHood !== false && rawOutfitHood !== false && (rawHeadHood || rawOutfitHood)) {
        const a = typeof rawOutfitHood === 'object' && rawOutfitHood ? rawOutfitHood : (typeof rawOutfitHood === 'string' ? { color: rawOutfitHood } : {});
        const b = typeof rawHeadHood === 'object' && rawHeadHood ? rawHeadHood : (typeof rawHeadHood === 'string' ? { color: rawHeadHood } : {});
        mergedHood = { color: coatCol, shadow: coatShad, ink: coatInk, ...a, ...b };
      }
      const isRestingHood = Boolean(mergedHood && (mergedHood.up === false || mergedHood.down === true));
      const activeUpHood = mergedHood && !isRestingHood ? mergedHood : undefined;

      // Back Hair (`後ろ髪`) drawn strictly BEHIND resting hood, shoulders, collar & bodice!
      const sharedHeadCfg = {
        age: build,
        height: headH,
        yaw: headOpts.yaw ?? yawDeg,
        pitch: headOpts.pitch ?? opts.pitch ?? (isCrouch ? 8 : -3),
        tilt: headOpts.tilt ?? opts.tilt ?? (isCrouch ? facing * 5 : 0),
        skin,
        light: opts.light,
        hair: opts.hair ?? headOpts.hair,
        eyes: opts.eyes ?? headOpts.eyes,
        mouth: opts.mouth ?? headOpts.mouth,
        expr: opts.expr ?? headOpts.expr,
        ...headOpts,
        hood: activeUpHood ?? false,
        neckAt,
      };
      if (!activeUpHood) {
        head(s, { ...sharedHeadCfg, part: 'back' });
      }

      // Resting draped hood cowl behind shoulders when hood is worn down (`フード後ろ垂れ` — NEVER circles the face!)
      if (isRestingHood) {
        const rhCol = mergedHood.color ?? coatCol;
        const rhShad = mergedHood.shadow ?? coatShad;
        const rhPoly = sampleClosed([
          [neckAt[0] - facing * shHalf * 0.66, neckAt[1] - headH * 0.06],
          [neckAt[0] - facing * shHalf * 0.92, chest[1] + headH * 0.24],
          [neckAt[0] - facing * shHalf * 0.34, chest[1] + headH * 0.38],
          [neckAt[0] + facing * shHalf * 0.44, chest[1] + headH * 0.20],
          [neckAt[0] + facing * shHalf * 0.36, neckAt[1] - headH * 0.04],
        ], 1.8);
        s.fill(rhPoly, { color: rhCol, to: rhShad, mura: 0.12 });
        s.stroke(rhPoly, { width: Math.max(0.95, headH * 0.020), color: coatInk, autoTrace: 0.76 });
      }

      // 2. Far Hand (drawn before fused coat+farSleeve; recessed dark cuff cavity surrounds wrist!)
      const drawCuffHollow = (elPt, wrPt, radCuff) => {
        const dx = wrPt[0] - elPt[0], dy = wrPt[1] - elPt[1];
        const dl = Math.hypot(dx, dy) || 1;
        const angW = Math.atan2(dy, dx);
        const cxCuff = wrPt[0] - (dx / dl) * radCuff * 0.34;
        const cyCuff = wrPt[1] - (dy / dl) * radCuff * 0.34;
        s.fill({ ellipse: [cxCuff, cyCuff, radCuff * 0.38, radCuff * 0.68, angW] }, {
          color: coatDeep, opacity: 0.52, crisp: true,
        });
      };
      const farExplicit = farArm.wr === lArmIK.end ? Array.isArray(rawLHand) : Array.isArray(rawRHand);
      const farInFront = farExplicit && (Math.abs(farArm.wr[0] - chest[0]) < shHalf * 1.15 || farArm.wr[1] < farArm.el[1]);
      if (!farInFront) {
        drawCuffHollow(farArm.el, farArm.wr, headH * 0.155);
        hand(s, {
          at: farArm.wr,
          size: headH * 0.32,
          angle: (Math.atan2(farArm.wr[1] - farArm.el[1], farArm.wr[0] - farArm.el[0]) * 180) / Math.PI,
          side: farArm.side,
          pose: farArm.pose,
          skin,
          glove: gloveOpt,
          light: opts.light,
        });
      }

      // 3. Tailored 2-Tier (`1影`+`2影`+`水彩境界`) Draped Coat/Raincoat/Cloak/Bodice + Fused Far Sleeve
      const lengthMul = Number(topObj.length ?? outfit.length ?? (shortsObj ? 0.39 : (garmentKind === 'raincoat' || garmentKind === 'coat' || garmentKind === 'cloak' ? 0.46 : garmentKind === 'bodice' ? 0.36 : 0.20)));
      const hemLen = isCrouch ? headH * 0.50 : clamp(Hpx * lengthMul - torsoLen, headH * 0.18, thighLen * 0.64);
      const windSway = Number(opts.wind ?? 0) * headH * 0.36;
      const hemFlare = Number(topObj.hemWidth ?? outfit.hemWidth ?? (garmentKind === 'cloak' ? 1.56 : garmentKind === 'raincoat' || garmentKind === 'coat' || garmentKind === 'bodice' ? 1.40 : 1.14));
      const rawHemY = rawCrop === 'bust' || rawCrop === 'chest'
        ? waist[1] + headH * 0.24
        : rawCrop === 'waist'
          ? pelvis[1] + headH * 0.28
          : Math.min(feet[1] - headH * 0.28, pelvis[1] + hemLen);
      const hemY = Math.min(H + headH * 0.35, rawHemY);
      const hemCx = pelvis[0] + windSway;
      const waistW = shHalf * (isChild ? 0.85 : garmentKind === 'bodice' ? 0.70 : 0.76);
      const splitX = hemCx + facing * headH * 0.08;
      const isOpenCoat = Boolean(topObj.open ?? outfit.open ?? (garmentKind === 'cloak'));

      if (isOpenCoat && hemLen > headH * 0.24 && rawCrop !== 'bust' && rawCrop !== 'chest') {
        const liningCol = topObj.lining ?? outfit.lining ?? s.mix(coatDeep, '#0d101c', 0.55);
        s.fill([
          [splitX - headH * 0.20, hemY + headH * 0.01],
          [splitX, hemY - headH * 0.28],
          [splitX + headH * 0.20, hemY + headH * 0.01],
          [splitX, hemY - headH * 0.04],
        ], { color: liningCol });
      }

      const hemNotchY = isOpenCoat ? hemY - headH * 0.16 : hemY + headH * 0.032;
      const torsoPoly = sampleClosed([
        [neckAt[0] - shHalf * 0.44, neckAt[1] - headH * 0.08],
        [shScreenL[0] - headH * 0.07, shScreenL[1] + headH * 0.02],
        [waist[0] - waistW, waist[1]],
        [hemCx - hipHalf * hemFlare, hemY - headH * 0.02],
        [hemCx - hipHalf * hemFlare * 0.62, hemY + headH * 0.045],
        [splitX - headH * 0.08, hemY + headH * 0.052],
        [splitX, hemNotchY],
        [splitX + headH * 0.08, hemY + headH * 0.048],
        [hemCx + hipHalf * hemFlare * 0.62, hemY + headH * 0.042],
        [hemCx + hipHalf * hemFlare, hemY - headH * 0.02],
        [waist[0] + waistW, waist[1]],
        [shScreenR[0] + headH * 0.07, shScreenR[1] + headH * 0.02],
        [neckAt[0] + shHalf * 0.44, neckAt[1] - headH * 0.08],
      ], 1.8);
      const [tbx0, tby0, tbx1, tby1] = polyBounds(torsoPoly.concat([farArm.sh, farArm.el, farArm.wr, nearArm.sh, nearArm.el, nearArm.wr]));
      const lightAngR = rad(opts.light ?? -55);
      const shadSide = Math.cos(lightAngR) >= 0 ? -1 : 1;
      const farShIn = [neckAt[0] * 0.22 + farArm.sh[0] * 0.78, farArm.sh[1] + headH * 0.08];
      const farForeMid = [farArm.el[0] * 0.45 + farArm.wr[0] * 0.55, farArm.el[1] * 0.45 + farArm.wr[1] * 0.55 + headH * 0.018];

      const nearShIn = [neckAt[0] * 0.22 + nearArm.sh[0] * 0.78, nearArm.sh[1] + headH * 0.08];
      const nearForeMid0 = [nearArm.el[0] * 0.45 + nearArm.wr[0] * 0.55, nearArm.el[1] * 0.45 + nearArm.wr[1] * 0.55 + headH * 0.018];
      const nearInFront = (nearArm.wr[1] < nearArm.el[1] + headH * 0.22) || (Math.abs(nearArm.wr[0] - chest[0]) < shHalf * 1.15);

      s.sculpt({
        parts: [
          { poly: torsoPoly },
          ...(farInFront ? [] : [{
            tube: [
              [farShIn[0], farShIn[1], headH * 0.162],
              [farArm.el[0], farArm.el[1], headH * 0.178],
              [farForeMid[0], farForeMid[1], headH * 0.170],
              [farArm.wr[0], farArm.wr[1], headH * 0.156],
            ],
          }]),
          ...(nearInFront ? [] : [{
            tube: [
              [nearShIn[0], nearShIn[1], headH * 0.162],
              [nearArm.el[0], nearArm.el[1], headH * 0.178],
              [nearForeMid0[0], nearForeMid0[1], headH * 0.170],
              [nearArm.wr[0], nearArm.wr[1], headH * 0.156],
            ],
          }]),
        ],
        light: opts.light ?? -55,
        shadow: coatShad,
        shadow2: coatDeep,
        waterEdge: 0.38,
        rim: opts.rim,
        ink: { color: coatInk, width: Math.max(1.0, headH * 0.021), role: 'cloth', colorTrace: 0.80 },
      }, (l) => {
        const padT = Math.max(28, headH * 0.42);
        l.fill([[tbx0 - padT, tby0 - padT], [tbx1 + padT, tby0 - padT], [tbx1 + padT, tby1 + padT], [tbx0 - padT, tby1 + padT]], {
          color: coatCol, to: s.mix(coatCol, coatShad, 0.20), angle: 88, mura: 0.06,
        });
        // Crisp 2-tier anime cel drapery planes (`1影` + `2影` like [img-130]!)
        const cel1 = sampleClosed([
          [chest[0] + shadSide * shHalf * 0.04, tby0 - 10],
          [chest[0] + shadSide * (tbx1 - tbx0 + 40), tby0 - 10],
          [hemCx + shadSide * (tbx1 - tbx0 + 40), tby1 + 10],
          [hemCx + shadSide * hipHalf * 0.16, tby1 + 10],
          [waist[0] + shadSide * waistW * 0.10, waist[1]],
        ], 2);
        l.fill(cel1, { color: coatShad, opacity: 0.44, softEdge: 1.4, crisp: true });
        l.brush([farArm.sh, farArm.el, farArm.wr], { width: headH * 0.32, color: coatShad, opacity: 0.42, softness: 0.35 });
        l.fold(waist, [
          [hemCx - hipHalf * hemFlare * 0.56, hemY + headH * 0.02],
          [hemCx + hipHalf * hemFlare * 0.48, hemY + headH * 0.01],
        ], { color: coatShad, width: headH * 0.14, ink: false });
        l.fold(farArm.el, [[farArm.sh[0] * 0.20 + farArm.el[0] * 0.80, farArm.sh[1] * 0.20 + farArm.el[1] * 0.80]], {
          color: coatDeep, width: headH * 0.055, ink: false,
        });
        const placketTop = [neckAt[0] + facing * headH * 0.05, neckAt[1] + headH * 0.12];
        const placketMid = [waist[0] + facing * headH * 0.08, waist[1]];
        const placketBot = [splitX, isOpenCoat ? hemY - headH * 0.16 : hemY + headH * 0.04];
        if (garmentKind !== 'cloak' && garmentKind !== 'bodice') {
          for (const sgn of [-1, 1]) {
            const lap = [
              [neckAt[0] + sgn * shHalf * 0.26, neckAt[1] + headH * 0.06],
              [neckAt[0] + sgn * shHalf * 0.48, chest[1] + headH * 0.24],
              [placketTop[0] + sgn * headH * 0.03, chest[1] + headH * 0.44],
            ];
            l.fill(lap, { color: s.mix(coatCol, '#ffffff', 0.07), to: coatShad, opacity: 0.68, crisp: true });
            if (coatTrim) {
              l.stroke([lap[0], lap[1], lap[2]], { width: Math.max(1.2, headH * 0.022), color: coatTrim, opacity: 0.90 });
            }
            l.stroke(lap, { width: Math.max(0.86, headH * 0.017), color: coatInk, opacity: 0.68, autoTrace: 0.74 });
          }
        }
        l.stroke(sampleOpen([placketTop, placketMid, placketBot], 2.5), {
          width: Math.max(0.95, headH * 0.019), color: coatInk, opacity: 0.72, autoTrace: 0.70,
        });
        if (!isOpenCoat && (garmentKind === 'raincoat' || garmentKind === 'coat' || garmentKind === 'jacket')) {
          const btnCol = coatTrim ?? s.mix(coatCol, '#fff5dc', 0.42);
          for (const bt of [0.26, 0.54, 0.80]) {
            const bx = placketTop[0] * (1 - bt) + placketBot[0] * bt + facing * headH * 0.035;
            const by = placketTop[1] * (1 - bt) + placketBot[1] * bt;
            if (by < H - 4) l.fill({ circle: [bx, by, Math.max(1.4, headH * 0.025)] }, { color: btnCol, to: coatInk, crisp: true });
          }
        }
        if ((garmentKind === 'raincoat' || garmentKind === 'coat' || garmentKind === 'jacket') && waist[1] + headH * 0.24 < H) {
          const pkX = waist[0] - facing * waistW * 0.42;
          const pkY = waist[1] + headH * 0.22;
          l.stroke([[pkX - headH * 0.16, pkY], [pkX + headH * 0.16, pkY + facing * headH * 0.03]], {
            width: Math.max(0.95, headH * 0.019), color: coatInk, opacity: 0.65,
          });
        }
      });

      // 4. Front Head + Hair + Hood locked directly onto `neckAt` (zero giraffe neck, zero duplicate hood ring!)
      const headRes = head(s, { ...sharedHeadCfg, part: 'front' });

      // Sleek Flared Anime Standing Collar (`立ち襟` like [img-130] — sharp outer peak, open V-throat, thin gold trim!)
      if (!activeUpHood && outfit.collar !== false) {
        const colSpec = outfit.collar;
        const colCol = typeof colSpec === 'string' ? colSpec : (colSpec?.color ?? outfit.collarColor ?? (garmentKind === 'bodice' ? '#f5f6fa' : coatCol));
        const colShad = colSpec?.shadow ?? s.mix(colCol, '#8c94b4', 0.30);
        const colInk = s.mix(colShad, coatInk, 0.42);
        const colTrim = colSpec?.trim ?? coatTrim;
        const colW = headH * 0.24;
        const colTopY = neckAt[1] - headH * 0.05;
        const colBotY = neckAt[1] + headH * 0.10;
        const vCenter = [neckAt[0] + facing * headH * 0.03, colBotY + headH * 0.05];
        for (const sgn of [-1, 1]) {
          const wing = Object.assign([
            [neckAt[0] + sgn * colW * 0.56, colTopY],
            [neckAt[0] + sgn * colW * 1.12, colTopY + headH * 0.07],
            [vCenter[0] + sgn * headH * 0.025, vCenter[1]],
            [neckAt[0] + sgn * colW * 0.42, colBotY - headH * 0.01],
          ], { straight: true });
          s.fill(wing, { color: colCol, to: colShad, crisp: true });
          if (colTrim) {
            s.stroke([wing[0], wing[1], wing[2]], { width: Math.max(1.05, headH * 0.019), color: colTrim, opacity: 0.90 });
          }
          s.stroke([wing[0], wing[1], wing[2]], { width: Math.max(0.80, headH * 0.015), color: colInk, opacity: 0.72, autoTrace: 0.82 });
        }
      }

      if (outfit.scarf || opts.scarf) {
        const scSpec = outfit.scarf ?? opts.scarf;
        const scCol = typeof scSpec === 'string' ? scSpec : (scSpec?.color ?? '#c84b44');
        const scShad = scSpec?.shadow ?? s.mix(scCol, '#381828', 0.44);
        const scRing = sampleClosed([
          [neckAt[0] - headH * 0.28, neckAt[1] - headH * 0.08],
          [neckAt[0] + headH * 0.28, neckAt[1] - headH * 0.08],
          [neckAt[0] + headH * 0.26, neckAt[1] + headH * 0.12],
          [neckAt[0] - headH * 0.26, neckAt[1] + headH * 0.12],
        ], 1.5);
        s.fill(scRing, { color: scCol, to: scShad, mura: 0.10 });
        s.stroke(scRing, { width: Math.max(0.92, headH * 0.019), color: coatInk, autoTrace: 0.74 });
        const scWind = Number(opts.wind ?? -facing * 0.35) * headH * 0.85;
        s.ribbon([
          [neckAt[0] + facing * headH * 0.12, neckAt[1] + headH * 0.06],
          [chest[0] + scWind * 0.5, chest[1] + headH * 0.32],
          [chest[0] + scWind * 1.1, waist[1] + headH * 0.05],
        ], { width0: headH * 0.18, width1: headH * 0.24, color: scCol, shadow: scShad });
      }

      // 5. Foreground Sleeve(s) & Cuff(s) — hanging non-crossing sleeves stay fused in torso `sculpt` (zero shoulder-cap ring!), while bent foreground arms paint cleanly in front!
      const fgArms = [];
      if (farInFront) fgArms.push(farArm);
      if (nearInFront) fgArms.push(nearArm);
      for (const arm of fgArms) {
        const armShIn = [neckAt[0] * 0.18 + arm.sh[0] * 0.82, arm.sh[1] + headH * 0.07];
        const cuffEnd = [arm.el[0] * 0.13 + arm.wr[0] * 0.87, arm.el[1] * 0.13 + arm.wr[1] * 0.87];
        const armForeMid = [arm.el[0] * 0.48 + cuffEnd[0] * 0.52, arm.el[1] * 0.48 + cuffEnd[1] * 0.52 + headH * 0.018];
        s.sculpt({
          parts: [{
            tube: [
              [armShIn[0], armShIn[1], headH * 0.156],
              [arm.el[0], arm.el[1], headH * 0.168],
              [armForeMid[0], armForeMid[1], headH * 0.158],
              [cuffEnd[0], cuffEnd[1], headH * 0.138],
            ],
          }],
          light: opts.light ?? -55,
          shadow: coatShad,
          shadow2: coatDeep,
          waterEdge: 0.34,
          ink: false,
        }, (l) => {
          const minX = Math.min(arm.sh[0], arm.el[0], arm.wr[0]) - headH;
          const maxX = Math.max(arm.sh[0], arm.el[0], arm.wr[0]) + headH;
          const minY = Math.min(arm.sh[1], arm.el[1], arm.wr[1]) - headH;
          const maxY = Math.max(arm.sh[1], arm.el[1], arm.wr[1]) + headH;
          l.fill([[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]], { color: coatCol, to: coatShad, mura: 0.06 });
          l.brush([[arm.sh[0], arm.sh[1] + headH * 0.08], [arm.el[0], arm.el[1] + headH * 0.09], [arm.wr[0], arm.wr[1] + headH * 0.07]], {
            width: headH * 0.16, color: coatShad, opacity: 0.40, softness: 0.28,
          });
        });
      }
      const handArms = [nearArm, ...(farInFront ? [farArm] : [])];
      for (const arm of handArms) {
        const foreDir = [arm.wr[0] - arm.el[0], arm.wr[1] - arm.el[1]];
        const fLen = Math.hypot(foreDir[0], foreDir[1]) || 1;
        const nx = -foreDir[1] / fLen, ny = foreDir[0] / fLen;
        drawCuffHollow(arm.el, arm.wr, headH * 0.152);
        if (coatTrim) {
          s.stroke([
            [arm.wr[0] - nx * headH * 0.14, arm.wr[1] - ny * headH * 0.14],
            [arm.wr[0] + nx * headH * 0.14, arm.wr[1] + ny * headH * 0.14],
          ], { width: Math.max(1.45, headH * 0.027), color: coatTrim });
        }
      }

      // 6. Umbrella Shaft + J-Handle BEFORE Foreground Hands so wrapped knuckles clasp the shaft naturally!
      if (umbCfg && umbGrip) {
        umbrella(s, { radius: Hpx * 0.46, tilt: -facing * 8, ...umbCfg, grip: umbGrip, part: 'shaft' });
      }
      for (const arm of handArms) {
        hand(s, {
          at: arm.wr,
          size: headH * 0.34,
          angle: (Math.atan2(arm.wr[1] - arm.el[1], arm.wr[0] - arm.el[0]) * 180) / Math.PI,
          side: arm.side,
          pose: arm.pose,
          skin,
          glove: gloveOpt,
          light: opts.light,
        });
      }

      const feetOut = Object.assign([feet[0], feet[1]], { l: [ankleL[0], feet[1]], r: [ankleR[0], feet[1]] });
      const figMinX = Math.min(tbx0, lArmIK.end[0], rArmIK.end[0], drawLowerBody ? ankleL[0] : tbx0, drawLowerBody ? ankleR[0] : tbx0) - headH * 0.35;
      const figMaxX = Math.max(tbx1, lArmIK.end[0], rArmIK.end[0], drawLowerBody ? ankleL[0] : tbx1, drawLowerBody ? ankleR[0] : tbx1) + headH * 0.35;
      const figTopY = headRes.box ? headRes.box[1] : neckAt[1] - headH * 1.15;
      const figBotY = drawLowerBody ? Math.min(H, feet[1] + headH * 0.1) : Math.min(H, hemY + headH * 0.15);
      const figBox = [Math.round(figMinX), Math.round(figTopY), Math.round(figMaxX - figMinX), Math.round(Math.max(24, figBotY - figTopY))];

      return {
        feet: feetOut,
        height: Hpx,
        headHeight: headH,
        facing,
        head: headRes,
        neck: neckAt,
        chest,
        waist,
        hip: pelvis,
        lShoulder,
        rShoulder,
        lElbow: lArmIK.mid,
        rElbow: rArmIK.mid,
        lHand: lArmIK.end,
        rHand: rArmIK.end,
        hands: { l: lArmIK.end, r: rArmIK.end },
        lKnee: kneeL,
        rKnee: kneeR,
        lFoot: feetOut.l,
        rFoot: feetOut.r,
        joints: {
          neck: neckAt, chest, waist, pelvis,
          lShoulder, rShoulder, lElbow: lArmIK.mid, rElbow: rArmIK.mid,
          lHand: lArmIK.end, rHand: rArmIK.end, lKnee: kneeL, rKnee: kneeR,
          lFoot: feetOut.l, rFoot: feetOut.r,
        },
        box: figBox,
      };
    }

    /** First-class Waist-Up / Bust Portrait Character Solver (`s.bust(opts)`) — eliminates manual polygon guesswork on half-body key art! */
    function bust(s, opts = {}) {
      return figure(s, { crop: opts.crop ?? (opts.chest ? 'bust' : 'waist'), ...opts });
    }

    return { head: hd.head, hand: hd.hand, heads: hd, umbrella, figure, bust };
  }
