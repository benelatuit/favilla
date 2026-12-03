  // =====================================================================
  // PURE MATH PROPORTION & ARTICULATED POSE SOLVERS (draws ZERO pixels!)
  //   - headGuide: 3D Loomis head / jawline / 3/4 eye foreshortening / snout guide
  //   - pose: articulated FK skeleton + exact ground-pinning for humans, quadrupeds & birds
  // =====================================================================

  function createGuides({ W, H }) {
    /**
     * 3D Loomis head / animal snout projection helper (`s.headGuide(opts)`).
     * Returns pure screen-space coordinates & smooth organic jaw contour; never draws a pixel.
     */
    function headGuide(opts = {}) {
      const [cx, cy] = Array.isArray(opts.at) ? opts.at.map(Number) : [W * 0.5, H * 0.42];
      const R = Math.max(12, Number(opts.size ?? opts.radius ?? 90));
      const yawDeg = clamp(Number(opts.yaw ?? -24), -85, 85);
      const pitchDeg = clamp(Number(opts.pitch ?? -5), -45, 45);
      const tiltDeg = Number(opts.tilt ?? 0);
      const style = String(opts.style ?? 'anime').toLowerCase();

      const yaw = (yawDeg * Math.PI) / 180;
      const pitch = (pitchDeg * Math.PI) / 180;
      const tilt = (tiltDeg * Math.PI) / 180;
      const cyw = Math.cos(yaw), syw = Math.sin(yaw);
      const cpt = Math.cos(pitch), spt = Math.sin(pitch);
      const ctl = Math.cos(tilt), stl = Math.sin(tilt);

      const proj = (lx, ly, lz) => {
        const x1 = lx * cyw + lz * syw;
        const z1 = -lx * syw + lz * cyw;
        const y2 = ly * cpt - z1 * spt;
        const z2 = ly * spt + z1 * cpt;
        const sx = cx + (x1 * ctl - y2 * stl) * R;
        const sy = cy + (x1 * stl + y2 * ctl) * R;
        return { x: sx, y: sy, z: z2 };
      };
      const pt = (lx, ly, lz) => { const p = proj(lx, ly, lz); return [p.x, p.y]; };

      const faceDir = yawDeg >= 0 ? 1 : -1;
      const isChibi = style === 'chibi';
      const isReal = style === 'realistic';
      const isSnout = style === 'snout' || style === 'animal' || style === 'cat' || style === 'fox' || style === 'wolf';

      const chinY = isChibi ? 1.04 : isReal ? 1.32 : isSnout ? 0.92 : 1.18;
      const eyeY = isChibi ? 0.24 : isReal ? 0.04 : isSnout ? -0.02 : 0.14;
      const eyeSep = isChibi ? 0.44 : isReal ? 0.38 : isSnout ? 0.42 : 0.41;
      const eyeRx = R * (isChibi ? 0.25 : isReal ? 0.14 : isSnout ? 0.17 : 0.20);
      const eyeRy = R * (isChibi ? 0.27 : isReal ? 0.09 : isSnout ? 0.15 : 0.21);
      const browY = eyeY - (isChibi ? 0.24 : isReal ? 0.18 : 0.22);
      const noseY = isChibi ? 0.48 : isReal ? 0.46 : isSnout ? 0.34 : 0.48;
      const noseZ = isSnout ? Number(opts.snoutLen ?? 1.48) : (isChibi ? 1.04 : 1.14);
      const mouthY = isChibi ? 0.72 : isReal ? 0.84 : isSnout ? 0.54 : 0.76;

      const pEyeL = proj(-eyeSep, eyeY, 0.92);
      const pEyeR = proj(eyeSep, eyeY, 0.92);
      const scaleL = clamp(0.45 + 0.55 * clamp(pEyeL.z, 0, 1), 0.32, 1.05);
      const scaleR = clamp(0.45 + 0.55 * clamp(pEyeR.z, 0, 1), 0.32, 1.05);

      const far = faceDir;
      const near = -faceDir;
      const absYaw = Math.abs(yaw);
      const cheekTuck = Math.sin(absYaw) * (isChibi ? 0.20 : 0.14);

      const jawPath = [
        pt(0, -1.02, 0.0),
        pt(far * 0.78, -0.74, 0.36),
        pt(far * 0.92, -0.18, 0.58),
        pt(far * (0.86 + cheekTuck), 0.36, 0.74),
        pt(far * 0.46, chinY * 0.82, 0.78),
        pt(0, chinY, isSnout ? noseZ * 0.75 : 0.92),
        pt(near * 0.56, chinY * 0.78, 0.52),
        pt(near * 0.94, 0.28, 0.08),
        pt(near * 0.98, -0.32, -0.18),
        pt(near * 0.72, -0.82, -0.22),
      ];

      const pEarL = proj(-0.98, 0.16, -0.06);
      const pEarR = proj(0.98, 0.16, -0.06);

      const result = {
        center: [cx, cy],
        size: R,
        yaw: yawDeg,
        pitch: pitchDeg,
        tilt: tiltDeg,
        facing: faceDir,
        proj: pt,
        jawPath,
        cranium: pt(0, -1.02, 0),
        hairCrown: pt(near * 0.12, -1.08, -0.06),
        hairline: [pt(near * 0.78, -0.58, 0.42), pt(0, -0.68, 0.78), pt(far * 0.74, -0.56, 0.46)],
        brow: pt(0, browY, 1.0),
        eyeL: { x: pEyeL.x, y: pEyeL.y, rx: eyeRx * scaleL, ry: eyeRy, scale: scaleL, visible: pEyeL.z > 0.05 },
        eyeR: { x: pEyeR.x, y: pEyeR.y, rx: eyeRx * scaleR, ry: eyeRy, scale: scaleR, visible: pEyeR.z > 0.05 },
        blushL: pt(-eyeSep * 1.15, eyeY + 0.32, 0.86),
        blushR: pt(eyeSep * 1.15, eyeY + 0.32, 0.86),
        nose: pt(0, noseY, noseZ),
        mouth: pt(0, mouthY, isSnout ? noseZ * 0.84 : 0.96),
        chin: pt(0, chinY, isSnout ? noseZ * 0.72 : 0.90),
        earL: { x: pEarL.x, y: pEarL.y, visible: pEarL.z > -0.65, scale: clamp(0.65 + pEarL.z * 0.35, 0.4, 1) },
        earR: { x: pEarR.x, y: pEarR.y, visible: pEarR.z > -0.65, scale: clamp(0.65 + pEarR.z * 0.35, 0.4, 1) },
        neckTop: pt(near * 0.14, chinY * 0.78, -0.14),
        neckBase: pt(near * 0.18, chinY + 0.48, -0.22),
      };

      if (isSnout) {
        result.muzzleBridge = [pt(0, eyeY + 0.04, 0.95), pt(0, noseY - 0.04, noseZ * 0.98)];
        result.animalEarL = { base: pt(-0.62, -0.78, -0.05), tip: pt(-0.98, -1.55, -0.12) };
        result.animalEarR = { base: pt(0.62, -0.78, -0.05), tip: pt(0.98, -1.55, -0.12) };
      }

      return result;
    }

    /**
     * Articulated FK skeleton & exact ground-pinning solver (`s.pose(opts)`).
     * Supports humanoids (any head ratio 3–8.5), quadrupeds (cat/fox/wolf/dog/deer/horse), and birds/owls.
     * Draws ZERO pixels; returns exact `joints` and variable-radius `spines` ready for `s.tube` / `s.clip` / `s.organic`.
     */
    function pose(opts = {}) {
      const kind = String(opts.kind ?? 'human').toLowerCase();
      const [gx, gy] = Array.isArray(opts.at) ? opts.at.map(Number) : [W * 0.5, H * 0.86];
      const Hpx = Math.max(40, Number(opts.height ?? 320));
      const facing = Number(opts.facing ?? 1) >= 0 ? 1 : -1;
      const ang = opts.angles ?? {};
      const rad = (deg) => ((Number(deg) || 0) * Math.PI) / 180;
      const step = (p, len, degFromDown) => {
        const a = rad(degFromDown) * facing;
        return [p[0] + Math.sin(a) * len, p[1] + Math.cos(a) * len];
      };
      const stepUp = (p, len, degFromUp) => {
        const a = rad(degFromUp) * facing;
        return [p[0] + Math.sin(a) * len, p[1] - Math.cos(a) * len];
      };

      if (kind === 'quadruped' || kind === 'cat' || kind === 'fox' || kind === 'wolf' || kind === 'dog' || kind === 'deer' || kind === 'horse') {
        const isSit = String(opts.pose ?? '').toLowerCase() === 'sit';
        const defBodyRatio = isSit ? 0.68 : (kind === 'fox' || kind === 'cat' ? 0.92 : 1.06);
        const bodyLen = Hpx * Number(opts.bodyRatio ?? defBodyRatio);
        const headR = Hpx * Number(opts.headRatio ?? (kind === 'cat' ? 0.23 : 0.215));
        const torsoSlope = Number(ang.torso ?? opts.lean ?? (isSit ? -42 : -4));
        const legLen = Hpx * 0.52;
        const hip0 = [0, 0];
        const shoulder0 = [hip0[0] + Math.cos(rad(torsoSlope)) * bodyLen * facing, hip0[1] + Math.sin(rad(torsoSlope)) * bodyLen];
        const chest = [hip0[0] + (shoulder0[0] - hip0[0]) * 0.72, hip0[1] + (shoulder0[1] - hip0[1]) * 0.72 + Hpx * 0.08];
        const waist = [hip0[0] + (shoulder0[0] - hip0[0]) * 0.34, hip0[1] + (shoulder0[1] - hip0[1]) * 0.34 + Hpx * 0.03];

        const neck = stepUp(shoulder0, Hpx * 0.22, Number(ang.neck ?? (isSit ? 18 : 32)));
        const head = stepUp(neck, headR * 0.85, Number(ang.head ?? (isSit ? 28 : 45)));
        const snout = [head[0] + facing * headR * 1.08, head[1] + headR * 0.16];

        // Compute front & hind legs, then adjust lower leg vertical span so BOTH front and hind planted paws meet ground cleanly!
        const elbowL = step(shoulder0, legLen * 0.48, Number(ang.frontL ?? (isSit ? -4 : -10)));
        let pawFL = step(elbowL, legLen * 0.54, Number(ang.frontLowerL ?? (isSit ? 4 : 8)));
        const shR = [shoulder0[0] - facing * Hpx * 0.06, shoulder0[1] + Hpx * 0.02];
        const elbowR = step(shR, legLen * 0.48, Number(ang.frontR ?? (isSit ? 6 : 16)));
        let pawFR = step(elbowR, legLen * 0.54, Number(ang.frontLowerR ?? (isSit ? 0 : -6)));

        const kneeL = step(hip0, legLen * 0.44, Number(ang.hindL ?? (isSit ? 56 : 22)));
        const hockL = step(kneeL, legLen * 0.36, Number(ang.hockL ?? (isSit ? -68 : -32)));
        let pawBL = step(hockL, legLen * 0.34, Number(ang.pawBL ?? (isSit ? 42 : 8)));

        const hipR = [hip0[0] + facing * Hpx * 0.05, hip0[1] + Hpx * 0.02];
        const kneeR = step(hipR, legLen * 0.44, Number(ang.hindR ?? (isSit ? 48 : -6)));
        const hockR = step(kneeR, legLen * 0.36, Number(ang.hockR ?? (isSit ? -62 : -22)));
        let pawBR = step(hockR, legLen * 0.34, Number(ang.pawBR ?? (isSit ? 38 : 14)));

        // Ground-level consistency: unless `opts.pinAll === false`, bring the front pair and hind pair to the same ground plane
        const groundRaw = Math.max(pawFL[1], pawFR[1], pawBL[1], pawBR[1]);
        if (opts.pinAll !== false) {
          const frontMax = Math.max(pawFL[1], pawFR[1]);
          const hindMax = Math.max(pawBL[1], pawBR[1]);
          const fDrop = groundRaw - frontMax;
          const hDrop = groundRaw - hindMax;
          if (fDrop > 1) {
            elbowL[1] += fDrop * 0.38; pawFL[1] += fDrop;
            elbowR[1] += fDrop * 0.38; pawFR[1] += fDrop;
          }
          if (hDrop > 1) {
            hockL[1] += hDrop * 0.42; pawBL[1] += hDrop;
            hockR[1] += hDrop * 0.42; pawBR[1] += hDrop;
          }
        }

        const tA = Number(ang.tail ?? (isSit ? -48 : -28));
        const tailSpan = Hpx * (kind === 'fox' ? 0.84 : 0.72);
        const tail1 = [hip0[0] - facing * tailSpan * 0.30, hip0[1] + Math.sin(rad(tA)) * tailSpan * 0.24];
        const tail2 = [tail1[0] - facing * tailSpan * 0.30, tail1[1] + Math.sin(rad(tA - 32)) * tailSpan * 0.28];
        const tail3 = [tail2[0] - facing * tailSpan * 0.16, tail2[1] - tailSpan * 0.18];

        const allPts = { hip: hip0, waist, chest, shoulder: shoulder0, neck, head, snout, elbowL, pawFL, elbowR, pawFR, kneeL, hockL, pawBL, kneeR, hockR, pawBR, tail1, tail2, tail3 };
        const lowestY = Math.max(pawFL[1], pawFR[1], pawBL[1], pawBR[1]);
        const midX = (hip0[0] + shoulder0[0]) * 0.5;
        const dx = gx - midX, dy = gy - lowestY;
        const shift = (p) => [p[0] + dx, p[1] + dy];
        const j = {};
        for (const [k, v] of Object.entries(allPts)) j[k] = shift(v);

        return {
          kind, facing, height: Hpx, headRadius: headR, groundY: gy, joints: j,
          spines: {
            torso: [[j.hip[0], j.hip[1], Hpx * 0.20], [j.waist[0], j.waist[1], Hpx * 0.17], [j.chest[0], j.chest[1], Hpx * 0.24], [j.shoulder[0], j.shoulder[1], Hpx * 0.20]],
            neck: [[j.shoulder[0], j.shoulder[1], Hpx * 0.16], [j.neck[0], j.neck[1], Hpx * 0.13], [j.head[0], j.head[1], headR * 0.72]],
            frontL: [[j.shoulder[0], j.shoulder[1], Hpx * 0.105], [j.elbowL[0], j.elbowL[1], Hpx * 0.068], [j.pawFL[0], j.pawFL[1], Hpx * 0.055]],
            frontR: [[j.shoulder[0] - facing * Hpx * 0.05, j.shoulder[1], Hpx * 0.095], [j.elbowR[0], j.elbowR[1], Hpx * 0.064], [j.pawFR[0], j.pawFR[1], Hpx * 0.052]],
            hindL: [[j.hip[0], j.hip[1], Hpx * 0.15], [j.kneeL[0], j.kneeL[1], Hpx * 0.10], [j.hockL[0], j.hockL[1], Hpx * 0.062], [j.pawBL[0], j.pawBL[1], Hpx * 0.054]],
            hindR: [[j.hip[0] + facing * Hpx * 0.04, j.hip[1], Hpx * 0.135], [j.kneeR[0], j.kneeR[1], Hpx * 0.092], [j.hockR[0], j.hockR[1], Hpx * 0.058], [j.pawBR[0], j.pawBR[1], Hpx * 0.052]],
            tail: [[j.hip[0] + facing * Hpx * 0.04, j.hip[1], Hpx * 0.10], [j.tail1[0], j.tail1[1], Hpx * 0.15], [j.tail2[0], j.tail2[1], Hpx * 0.16], [j.tail3[0], j.tail3[1], Hpx * 0.045]],
          },
        };
      }

      if (kind === 'bird' || kind === 'owl' || kind === 'hawk' || kind === 'crow') {
        const isOwl = kind === 'owl';
        const bodyH = Hpx * (isOwl ? 0.66 : 0.58);
        const headR = Hpx * (isOwl ? 0.20 : 0.18);
        const posture = Number(ang.torso ?? opts.lean ?? (isOwl ? 12 : 22));
        const perch = [0, 0];
        // Plump low-slung pelvis sitting snugly right onto the perch so feathers meet gripping talons!
        const pelvis = stepUp(perch, Hpx * (isOwl ? 0.11 : 0.18), -posture * 0.3);
        const chest = stepUp(pelvis, bodyH * 0.52, posture);
        const neck = stepUp(chest, bodyH * 0.34, posture * 0.45);
        const head = stepUp(neck, headR * 0.78, Number(ang.head ?? 4));
        const beak = [head[0] + facing * headR * 1.12, head[1] + headR * 0.15];
        const tail = step(pelvis, Hpx * 0.42, -posture - 24);
        const wingElbow = [chest[0] - facing * Hpx * 0.24, chest[1] - Hpx * 0.12];
        const wingTip = [wingElbow[0] - facing * Hpx * 0.42, wingElbow[1] + Hpx * 0.24];
        const dx = gx - perch[0], dy = gy - perch[1];
        const shift = (p) => [p[0] + dx, p[1] + dy];
        const j = { perch: shift(perch), pelvis: shift(pelvis), chest: shift(chest), neck: shift(neck), head: shift(head), beak: shift(beak), tail: shift(tail), wingElbow: shift(wingElbow), wingTip: shift(wingTip) };
        return {
          kind, facing, height: Hpx, headRadius: headR, groundY: gy, joints: j,
          spines: {
            body: [
              [j.perch[0] - facing * Hpx * 0.04, j.perch[1] - Hpx * 0.02, Hpx * (isOwl ? 0.19 : 0.14)],
              [j.pelvis[0], j.pelvis[1], Hpx * (isOwl ? 0.24 : 0.18)],
              [j.chest[0], j.chest[1], Hpx * (isOwl ? 0.27 : 0.24)],
              [j.neck[0], j.neck[1], Hpx * (isOwl ? 0.19 : 0.15)],
              [j.head[0], j.head[1], headR * 0.92],
            ],
            wing: [[j.chest[0], j.chest[1], Hpx * 0.12], [j.wingElbow[0], j.wingElbow[1], Hpx * 0.10], [j.wingTip[0], j.wingTip[1], Hpx * 0.04]],
            tail: [[j.pelvis[0], j.pelvis[1], Hpx * 0.10], [j.tail[0], j.tail[1], Hpx * 0.07]],
          },
        };
      }

      // Humanoid articulated skeleton (supports ANY head ratio: 3.5 chibi -> 6.5 anime teen -> 7.5 heroic!)
      const heads = clamp(Number(opts.heads ?? 6.5), 2.8, 9.0);
      const headH = Hpx / heads;
      const headR = headH * 0.5;
      const torsoLean = Number(ang.torso ?? opts.lean ?? 5);
      const neckLen = headH * 0.36;
      const torsoLen = headH * clamp(heads * 0.33, 0.95, 2.5);
      const legLen = Math.max(headH * 0.9, Hpx - headH - neckLen - torsoLen);
      const thighLen = legLen * 0.51;
      const shinLen = legLen * 0.49;
      const upperArm = torsoLen * 0.50;
      const foreArm = torsoLen * 0.48;
      const shHalf = headH * (heads < 4.5 ? 0.58 : 0.72) * clamp(Number(opts.turn ?? 0.62), 0.22, 1.0);
      const hipHalf = shHalf * 0.72;

      const pelvis = [0, 0];
      const waist = stepUp(pelvis, torsoLen * 0.42, torsoLean * 0.7);
      const chest = stepUp(pelvis, torsoLen, torsoLean);
      const neck = stepUp(chest, neckLen, Number(ang.neck ?? torsoLean * 0.5));
      const head = stepUp(neck, headR * 1.05, Number(ang.head ?? torsoLean * 0.2));

      const shoulderL = [chest[0] - shHalf * facing, chest[1] + headH * 0.12];
      const shoulderR = [chest[0] + shHalf * facing, chest[1] + headH * 0.10];
      const elbowL = step(shoulderL, upperArm, Number(ang.armL ?? -16));
      const wristL = step(elbowL, foreArm, Number(ang.forearmL ?? 10));
      const elbowR = step(shoulderR, upperArm, Number(ang.armR ?? 18));
      const wristR = step(elbowR, foreArm, Number(ang.forearmR ?? 38));

      const hipL = [pelvis[0] - hipHalf * facing, pelvis[1] + headH * 0.06];
      const hipR = [pelvis[0] + hipHalf * facing, pelvis[1] + headH * 0.06];
      const kneeL = step(hipL, thighLen, Number(ang.legL ?? -12));
      const ankleL = step(kneeL, shinLen, Number(ang.kneeL ?? -18));
      const footL = [ankleL[0] + facing * headH * 0.38, ankleL[1] + headH * 0.14];

      const kneeR = step(hipR, thighLen, Number(ang.legR ?? 14));
      const ankleR = step(kneeR, shinLen, Number(ang.kneeR ?? 6));
      const footR = [ankleR[0] + facing * headH * 0.38, ankleR[1] + headH * 0.14];

      const lowestY = Math.max(footL[1], footR[1], ankleL[1], ankleR[1]);
      const dx = gx - pelvis[0], dy = gy - lowestY;
      const shift = (p) => [p[0] + dx, p[1] + dy];
      const rawJ = { pelvis, waist, chest, neck, head, shoulderL, shoulderR, elbowL, wristL, elbowR, wristR, hipL, hipR, kneeL, ankleL, footL, kneeR, ankleR, footR };
      const j = {};
      for (const [k, v] of Object.entries(rawJ)) j[k] = shift(v);

      return {
        kind: 'human', facing, height: Hpx, heads, headRadius: headR, groundY: gy, joints: j,
        spines: {
          torso: [[j.pelvis[0], j.pelvis[1], hipHalf * 1.15], [j.waist[0], j.waist[1], hipHalf * 0.92], [j.chest[0], j.chest[1], shHalf * 1.05]],
          neck: [[j.chest[0], j.chest[1], headR * 0.44], [j.neck[0], j.neck[1], headR * 0.36], [j.head[0], j.head[1] + headR * 0.35, headR * 0.34]],
          armL: [[j.shoulderL[0], j.shoulderL[1], headR * 0.34], [j.elbowL[0], j.elbowL[1], headR * 0.25], [j.wristL[0], j.wristL[1], headR * 0.18]],
          armR: [[j.shoulderR[0], j.shoulderR[1], headR * 0.34], [j.elbowR[0], j.elbowR[1], headR * 0.25], [j.wristR[0], j.wristR[1], headR * 0.18]],
          legL: [[j.hipL[0], j.hipL[1], headR * 0.48], [j.kneeL[0], j.kneeL[1], headR * 0.32], [j.ankleL[0], j.ankleL[1], headR * 0.20]],
          legR: [[j.hipR[0], j.hipR[1], headR * 0.48], [j.kneeR[0], j.kneeR[1], headR * 0.32], [j.ankleR[0], j.ankleR[1], headR * 0.20]],
        },
      };
    }

    // ---------- 2D Clip Studio Paint style 1/2/3-point perspective ruler (`s.persp`) ----------

    /** Solve exact 3x3 projective homography mapping unit square [0..1]^2 -> quad [TL, TR, BR, BL]. */
    function quadHomography(quad) {
      const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad.map((p) => [Number(p[0]), Number(p[1])]);
      const dx1 = x1 - x2, dy1 = y1 - y2;
      const dx2 = x3 - x2, dy2 = y3 - y2;
      const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
      const det = dx1 * dy2 - dx2 * dy1;
      let g = 0, h = 0;
      if (Math.abs(det) > 1e-6) {
        g = (sx * dy2 - dx2 * sy) / det;
        h = (dx1 * sy - sx * dy1) / det;
      }
      const a = x1 - x0 + g * x1;
      const b = x3 - x0 + h * x3;
      const c = x0;
      const d = y1 - y0 + g * y1;
      const e = y3 - y0 + h * y3;
      const f = y0;
      return (u, v) => {
        const w = g * u + h * v + 1;
        if (Math.abs(w) < 1e-6) return [c, f];
        return [(a * u + b * v + c) / w, (d * u + e * v + f) / w];
      };
    }

    /**
     * Exact 1-point, 2-point, or 3-point 2D perspective ruler (`s.persp({ horizon, vpL, vpR, vpZ })`):
     * Eliminates divergent vanishing lines, non-foreshortened equal-spaced windows/tiles, mismatched figure scales,
     * and floating bases without forcing rigid 3D CAD greyboxes!
     */
    function persp(opts = {}) {
      const horizon = Number(opts.horizon ?? H * 0.48);
      const vpL = opts.vpL ? opts.vpL.map(Number) : (opts.vp ? opts.vp.map(Number) : [-W * 0.25, horizon]);
      const vpR = opts.vpR ? opts.vpR.map(Number) : (opts.vp ? opts.vp.map(Number) : [W * 1.25, horizon]);
      const vpZ = opts.vpZ ? opts.vpZ.map(Number) : null; // 3rd vanishing point for extreme low/high-angle shots!
      const refY = Number(opts.refY ?? H * 0.85);
      const refHeight = Number(opts.refHeight ?? H * 0.28);

      const getVp = (which) => {
        if (Array.isArray(which)) return which.map(Number);
        if (which === 'R' || which === 'right') return vpR;
        if (which === 'Z' || which === 'vertical') return vpZ;
        return vpL;
      };

      const intersect = (p1, p2, p3, p4) => {
        const d = (p1[0] - p2[0]) * (p3[1] - p4[1]) - (p1[1] - p2[1]) * (p3[0] - p4[0]);
        if (Math.abs(d) < 1e-6) return [(p2[0] + p4[0]) * 0.5, (p2[1] + p4[1]) * 0.5];
        const a = p1[0] * p2[1] - p1[1] * p2[0];
        const b = p3[0] * p4[1] - p3[1] * p4[0];
        return [
          (a * (p3[0] - p4[0]) - (p1[0] - p2[0]) * b) / d,
          (a * (p3[1] - p4[1]) - (p1[1] - p2[1]) * b) / d,
        ];
      };

      const ray = (pt, which, t = 0.5) => {
        const v = getVp(which);
        if (!v) return [pt[0], pt[1] - t * 100];
        return [pt[0] + (v[0] - pt[0]) * t, pt[1] + (v[1] - pt[1]) * t];
      };

      const verticalAt = (basePt, heightPx) => {
        if (!vpZ) return [basePt[0], basePt[1] - heightPx];
        const dx = vpZ[0] - basePt[0], dy = vpZ[1] - basePt[1];
        const dist = Math.hypot(dx, dy) || 1;
        const sign = vpZ[1] < basePt[1] ? 1 : -1;
        return [basePt[0] + (dx / dist) * heightPx * sign, basePt[1] + (dy / dist) * heightPx * sign];
      };

      const tagQuad = (q) => {
        Object.defineProperty(q, 'straight', { value: true, enumerable: false });
        return q;
      };

      /** Build exact 1/2/3-point perspective wall quad `[TL, TR, BR, BL]` from near bottom corner toward `vp`. */
      const wall = (nearBot, depthT, heightPx, which = 'L') => {
        const vp = getVp(which);
        const bl = nearBot.map(Number);
        const tl = verticalAt(bl, heightPx);
        const t = clamp(Number(depthT), 0.02, 0.96);
        const br = [bl[0] + (vp[0] - bl[0]) * t, bl[1] + (vp[1] - bl[1]) * t];
        let tr;
        if (vpZ) {
          tr = intersect(tl, vp, br, vpZ);
        } else {
          // Intersect vertical line x = br[0] with top ray tl -> vp
          const u = Math.abs(vp[0] - tl[0]) > 1e-5 ? (br[0] - tl[0]) / (vp[0] - tl[0]) : t;
          tr = [br[0], tl[1] + (vp[1] - tl[1]) * u];
        }
        return tagQuad([tl, tr, br, bl]);
      };

      /** Build exact perspective ground/road/canal/tabletop quad `[farL, farR, nearR, nearL]`. */
      const floor = (nearL, nearR, depthT = 0.55, which = 'L') => {
        const vp = getVp(which);
        const nl = nearL.map(Number), nr = nearR.map(Number);
        const t = clamp(Number(depthT), 0.02, 0.96);
        const fl = [nl[0] + (vp[0] - nl[0]) * t, nl[1] + (vp[1] - nl[1]) * t];
        // Horizontal far edge keeps exact level perspective at y = fl[1]
        const u = Math.abs(vp[1] - nr[1]) > 1e-5 ? (fl[1] - nr[1]) / (vp[1] - nr[1]) : t;
        const fr = [nr[0] + (vp[0] - nr[0]) * u, fl[1]];
        return tagQuad([fl, fr, nr, nl]);
      };

      /** True projective subdivision of ANY quad `[TL, TR, BR, BL]` into `cols x rows` foreshortened quads. */
      const subdivide = (quad, cols = 4, rows = 3) => {
        const map = quadHomography(quad);
        const cN = Math.max(1, Math.round(cols));
        const rN = Math.max(1, Math.round(rows));
        const grid = [];
        for (let r = 0; r <= rN; r++) {
          const row = [];
          for (let c = 0; c <= cN; c++) row.push(map(c / cN, r / rN));
          grid.push(row);
        }
        const cells = [];
        for (let r = 0; r < rN; r++) {
          for (let c = 0; c < cN; c++) {
            cells.push(tagQuad([grid[r][c], grid[r][c + 1], grid[r + 1][c + 1], grid[r + 1][c]]));
          }
        }
        return { grid, cells, at: map };
      };

      /** Extract a single sub-quad `[u0..u1, v0..v1]` inside a perspective quad (windows, doors, panels, arches). */
      const inset = (quad, u0, v0, u1, v1) => {
        const map = quadHomography(quad);
        return tagQuad([map(u0, v0), map(u1, v0), map(u1, v1), map(u0, v1)]);
      };

      /** Return a closed 5-point straight polyline `[TL, TR, BR, BL, TL]` for crisp architectural `s.ink(pr.frame(quad))` frames. */
      const frame = (quad) => tagQuad([quad[0], quad[1], quad[2], quad[3], quad[0]]);

      /**
       * Render warm glowing shoji screens / paned timber bays onto any perspective `quad` (`pr.shoji(s, quad, opts)`):
       * Automatically fades fine mullion lines with screen pixel size (`越远越淡`) and varies warm interior amber glow per bay!
       */
      const shoji = (studio, quad, sOpts = {}) => {
        if (!studio || !Array.isArray(quad) || quad.length < 4) return;
        const bays = Math.max(1, Math.round(Number(sOpts.bays ?? 3)));
        const panesX = Math.max(2, Math.round(Number(sOpts.panesX ?? 3)));
        const panesY = Math.max(2, Math.round(Number(sOpts.panesY ?? 4)));
        const timber = sOpts.timber ?? '#231311';
        const timberLit = sOpts.timberLit ?? '#52291c';
        const glowHot = sOpts.glowHot ?? '#ffd98a';
        const glowMid = sOpts.glow ?? '#e88b38';
        const glowDim = sOpts.glowDim ?? '#702d16';
        const litRatio = clamp(Number(sOpts.litRatio ?? 0.76), 0, 1);
        const hRand = rng((Math.round(quad[0][0] * 13 + quad[0][1] * 31) + Number(sOpts.seed ?? 7)) >>> 0);

        studio.fill(quad, { color: timber, to: timberLit, mura: 0.14 });
        const bayGrid = subdivide(quad, bays, 1);
        for (let b = 0; b < bayGrid.cells.length; b++) {
          const cell = inset(quad, (b + 0.07) / bays, 0.08, (b + 0.93) / bays, 0.94);
          const cellW = Math.hypot(cell[1][0] - cell[0][0], cell[1][1] - cell[0][1]);
          const cellH = Math.hypot(cell[3][0] - cell[0][0], cell[3][1] - cell[0][1]);
          if (cellW < 2.2 || cellH < 2.5) continue;
          const isLit = hRand() <= litRatio;
          const warmth = hRand();
          const cTop = isLit ? studio.mix(glowMid, glowHot, 0.25 + warmth * 0.65) : glowDim;
          const cBot = isLit ? studio.mix(glowDim, glowMid, 0.35 + warmth * 0.45) : studio.mix(timber, glowDim, 0.4);
          studio.fill(cell, { color: cTop, to: cBot, mura: 0.12 });

          // Distance-adaptive shoji lattice: fade out sub-pixel mullions cleanly at far depth!
          const pxPerPane = Math.min(cellW / panesX, cellH / panesY);
          if (pxPerPane >= 3.2) {
            const sub = subdivide(cell, panesX, panesY);
            const mulAlpha = clamp((pxPerPane - 3.0) / 8.0, 0.16, 0.78);
            const mulW = clamp(pxPerPane * 0.09, 0.6, 1.5);
            for (let c = 1; c < panesX; c++) {
              studio.stroke(tagQuad([sub.grid[0][c], sub.grid[panesY][c]]), {
                width: mulW, color: timber, opacity: mulAlpha, broken: 0.08,
              });
            }
            for (let r = 1; r < panesY; r++) {
              studio.stroke(tagQuad([sub.grid[r][0], sub.grid[r][panesX]]), {
                width: mulW * 0.85, color: timber, opacity: mulAlpha * 0.85, broken: 0.10,
              });
            }
          }
          studio.stroke(frame(cell), { width: clamp(cellW * 0.035, 0.7, 1.8), color: timber, opacity: 0.88 });
        }
      };

      /**
       * Perspective-foreshortened timber veranda/bridge railing (`pr.railing(s, p0, p1, opts)`):
       * Projects balusters with true foreshortening and warm top-rail rim light without rigid CAD wireframes.
       */
      const railing = (studio, p0, p1, rOpts = {}) => {
        if (!studio || !Array.isArray(p0) || !Array.isArray(p1)) return;
        const h0 = Number(rOpts.height0 ?? rOpts.height ?? 26);
        const h1 = Number(rOpts.height1 ?? h0 * clamp(scaleAt(p1[1]) / Math.max(0.08, scaleAt(p0[1])), 0.22, 1.8));
        const dirSgn = rOpts.invert ? -1 : 1;
        const t0 = verticalAt(p0, h0 * dirSgn);
        const t1 = verticalAt(p1, h1 * dirSgn);
        const m0 = [p0[0] * 0.35 + t0[0] * 0.65, p0[1] * 0.35 + t0[1] * 0.65];
        const m1 = [p1[0] * 0.35 + t1[0] * 0.65, p1[1] * 0.35 + t1[1] * 0.65];
        const col = rOpts.color ?? '#2a1612';
        const rim = rOpts.rim ?? '#d98a43';
        const spanPx = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
        const posts = clamp(Math.round(Number(rOpts.posts ?? spanPx / 14)), 3, 42);
        const postAlpha = clamp(Math.min(h0, h1) / 10, 0.25, 0.92);

        for (let i = 0; i <= posts; i++) {
          // Slight perspective bunching toward the smaller end
          const uRaw = i / posts;
          const gamma = h1 < h0 ? 0.78 : 1.25;
          const u = Math.pow(uRaw, gamma);
          const bx = p0[0] + (p1[0] - p0[0]) * u;
          const by = p0[1] + (p1[1] - p0[1]) * u;
          const tx = t0[0] + (t1[0] - t0[0]) * u;
          const ty = t0[1] + (t1[1] - t0[1]) * u;
          const isMajor = i === 0 || i === posts || i % 4 === 0;
          studio.stroke(tagQuad([[bx, by], [tx, ty]]), {
            width: isMajor ? clamp((h0 + h1) * 0.06, 0.9, 2.6) : clamp((h0 + h1) * 0.032, 0.6, 1.4),
            color: col,
            opacity: isMajor ? 0.95 : postAlpha,
          });
        }
        studio.stroke(tagQuad([p0, p1]), { width: clamp((h0 + h1) * 0.055, 0.9, 2.4), color: col });
        studio.stroke(tagQuad([m0, m1]), { width: clamp((h0 + h1) * 0.035, 0.65, 1.5), color: col, opacity: postAlpha });
        studio.stroke(tagQuad([t0, t1]), { width: clamp((h0 + h1) * 0.065, 1.0, 2.8), color: col });
        if (rOpts.rim !== false) {
          studio.stroke(tagQuad([t0, t1]), { width: clamp((h0 + h1) * 0.028, 0.6, 1.3), color: rim, opacity: 0.72 });
        }
      };

      /**
       * Multi-tier receding architectural gallery/veranda abyss generator (`pr.tiers(s, opts)`):
       * Projects staggered upright & inverted timber pavilions, glowing shoji bays, railings, and chasm haze toward `vp`.
       */
      const tiers = (studio, tOpts = {}) => {
        if (!studio) return [];
        const levels = clamp(Math.round(Number(tOpts.levels ?? tOpts.count ?? 5)), 2, 9);
        const seedBase = Math.round(Number(tOpts.seed ?? 42));
        const tRand = rng((seedBase * 131 + 17) >>> 0);
        const includeInverted = tOpts.inverted !== false;
        const hazeCol = tOpts.haze ?? '#f29b38';
        const darkWood = tOpts.timber ?? '#1f100e';
        const built = [];

        // Paint from deepest chasm tier outward to foreground so overlap & atmospheric haze build naturally!
        for (let lv = levels - 1; lv >= 0; lv--) {
          const depthU = (lv + 1) / (levels + 0.6); // 0 = foreground, ~0.9 = deep core
          const nearT = clamp(depthU * 0.68, 0.04, 0.86);
          const spanT = clamp((1 - depthU) * 0.34 + 0.12, 0.08, 0.45);
          const hScale = Math.pow(1 - depthU * 0.75, 1.12);
          const storyH = Number(tOpts.storyHeight ?? H * 0.24) * hScale;

          for (const sideSgn of [-1, 1]) {
            const which = sideSgn < 0 ? 'R' : 'L';
            const edgeX = sideSgn < 0 ? W * (-0.04 + depthU * 0.30 + (tRand() - 0.5) * 0.04) : W * (1.04 - depthU * 0.30 + (tRand() - 0.5) * 0.04);
            const bands = includeInverted ? [-1, 1] : [1];
            for (const vBand of bands) {
              const baseOff = (0.16 + (1 - depthU) * 0.34 + tRand() * 0.08) * H;
              const yBase = clamp(horizon + vBand * baseOff, H * 0.02, H * 0.98);
              const rawWall = wall([edgeX, yBase], spanT, storyH * (0.85 + tRand() * 0.35), which);
              // Shift deeper tiers slightly closer to vanishing core
              const q = nearT > 0.08 ? tagQuad(rawWall.map((p) => ray(p, which, nearT * 0.55))) : rawWall;
              shoji(studio, q, {
                bays: clamp(Math.round(4 - depthU * 2 + tRand() * 2), 2, 5),
                panesX: 3,
                panesY: 4,
                timber: darkWood,
                timberLit: studio.mix(darkWood, hazeCol, 0.18 + depthU * 0.25),
                glowHot: tOpts.glowHot ?? '#ffe49e',
                glow: tOpts.glow ?? '#ea8d35',
                glowDim: tOpts.glowDim ?? '#6b2914',
                litRatio: clamp(0.84 - depthU * 0.18, 0.45, 0.92),
                seed: seedBase + lv * 37 + (sideSgn > 0 ? 11 : 3) + (vBand < 0 ? 71 : 0),
              });
              // Veranda deck beam, cantilevered dark eave overhang, vertical support posts & foreshortened railing
              const railP0 = vBand > 0 ? q[3] : q[0];
              const railP1 = vBand > 0 ? q[2] : q[1];
              const deckH = Math.max(3, storyH * 0.08) * vBand;
              const deckQuad = tagQuad([
                railP0,
                railP1,
                [railP1[0], railP1[1] + deckH],
                [railP0[0], railP0[1] + deckH],
              ]);
              studio.fill(deckQuad, { color: darkWood, to: studio.mix(darkWood, hazeCol, 0.22) });
              // Vertical structural timber columns dropping into the chasm
              for (const pu of [0.08, 0.52, 0.92]) {
                const px = railP0[0] + (railP1[0] - railP0[0]) * pu;
                const py = railP0[1] + (railP1[1] - railP0[1]) * pu;
                studio.stroke([[px, py], [px, py + vBand * storyH * 0.65]], {
                  width: Math.max(1.4, storyH * 0.035),
                  color: darkWood,
                  opacity: clamp(0.88 - depthU * 0.35, 0.35, 0.9),
                });
              }
              railing(studio, railP0, railP1, {
                height0: Math.max(4, storyH * 0.22),
                height1: Math.max(2.5, storyH * 0.15),
                invert: vBand < 0,
                color: darkWood,
                rim: studio.mix(hazeCol, '#ffe29a', 0.45),
              });
              // Warm hanging lantern orb on near/mid galleries
              if (depthU < 0.65 && tRand() > 0.35) {
                const lu = 0.28 + tRand() * 0.48;
                const lx = railP0[0] + (railP1[0] - railP0[0]) * lu;
                const ly = railP0[1] + (railP1[1] - railP0[1]) * lu + vBand * Math.max(5, storyH * 0.12);
                const lr = Math.max(2, storyH * 0.032);
                studio.fill({ ellipse: [lx, ly, lr, lr * 1.35, 0] }, { color: '#fff3c4', to: '#f29b38' });
              }
              built.push(q);
            }
          }

          // Spanning wooden bridge across select mid-depth tiers + warm abyssal haze veil
          if (lv % 2 === 1 && tOpts.bridges !== false) {
            const by = horizon + (lv % 4 === 1 ? 1 : -1) * H * (0.08 + (1 - depthU) * 0.14);
            const bx0 = W * (0.24 + depthU * 0.14);
            const bx1 = W * (0.76 - depthU * 0.14);
            const bh = Math.max(4, storyH * 0.16);
            const bridgeQuad = tagQuad([[bx0, by], [bx1, by], [bx1, by + bh], [bx0, by + bh]]);
            studio.fill(bridgeQuad, { color: darkWood, to: studio.mix(darkWood, hazeCol, 0.28) });
            railing(studio, [bx0, by], [bx1, by], {
              height0: Math.max(4, bh * 0.95),
              height1: Math.max(4, bh * 0.95),
              color: darkWood,
              rim: '#f6b35e',
            });
          }
          if (depthU > 0.28) {
            studio.glaze({
              at: [ (vpL[0] + vpR[0]) * 0.5, horizon ],
              radius: [W * (0.55 - depthU * 0.22), H * (0.42 - depthU * 0.15)],
              color: hazeCol,
              strength: 0.08 + depthU * 0.06,
              blend: 'screen',
            });
          }
        }
        return built;
      };

      /** Exact horizon-law scale factor & planted ground anchor for figures/props at screen foot position `(x, footY)`. */
      const scaleAt = (footY) => {
        const denom = Math.max(18, Math.abs(refY - horizon));
        return Math.max(0.06, Math.abs(footY - horizon) / denom);
      };

      const stand = (x, footY, relScale = 1.0) => {
        const sc = scaleAt(footY) * Number(relScale);
        const hPx = refHeight * sc;
        const head = verticalAt([x, footY], hPx);
        const sw = hPx * 0.24;
        const sh = Math.max(3, sw * 0.28);
        return {
          feet: [x, footY],
          head,
          height: hPx,
          scale: sc,
          eyeY: horizon,
          shadowEllipse: [x, footY, sw, sh],
        };
      };

      /** Paint faint non-intrusive construction perspective guides onto a sketch/debug layer. */
      const drawGuides = (layer, gOpts = {}) => {
        const cx = layer.getContext('2d');
        cx.save();
        cx.strokeStyle = gOpts.color ?? 'rgba(72, 168, 224, 0.35)';
        cx.lineWidth = Number(gOpts.width ?? 1);
        cx.setLineDash([6, 5]);
        // Horizon line
        cx.beginPath(); cx.moveTo(0, horizon); cx.lineTo(W, horizon); cx.stroke();
        // Vanishing rays
        const nRays = Math.max(4, Math.round(Number(gOpts.rays ?? 10)));
        for (const vp of [vpL, vpR, vpZ]) {
          if (!vp) continue;
          for (let i = 0; i < nRays; i++) {
            const ang = (i / nRays) * Math.PI * 2;
            cx.beginPath();
            cx.moveTo(vp[0], vp[1]);
            cx.lineTo(vp[0] + Math.cos(ang) * Math.max(W, H) * 2.5, vp[1] + Math.sin(ang) * Math.max(W, H) * 2.5);
            cx.stroke();
          }
        }
        cx.restore();
      };

      return { horizon, vpL, vpR, vpZ, ray, wall, floor, subdivide, inset, frame, shoji, railing, tiers, scaleAt, stand, drawGuides, homography: quadHomography };
    }

    return { headGuide, pose, persp };
  }
