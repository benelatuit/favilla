// Favilla paint engine — living creatures & flocks (`s.creature`, `s.flock`).
// Renders plump unified organic silhouettes (`s.sculpt` union — ZERO wooden ball-joint seams!)
// for ducks, ducklings, owls, birds, cats, and foxes with rich plumage/fur tiers, splash dynamics, and puddle reflections.

  function createCreatures({ W, H, seed }) {
    const rad = (deg) => ((Number(deg) || 0) * Math.PI) / 180;

    function colorLum(hex) {
      const c = parseColor(hex, [180, 180, 180, 1]);
      return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
    }

    function creature(s, opts = {}) {
      const kind = String(opts.species ?? opts.kind ?? 'duckling').toLowerCase();
      const at = Array.isArray(opts.at) ? opts.at.map(Number) : [W * 0.5, H * 0.8];
      const sz = Math.max(10, Number(opts.size ?? opts.height ?? (kind.includes('duck') ? 48 : 68)));
      const facing = Number(opts.facing ?? 1) >= 0 ? 1 : -1;
      const poseName = String(opts.pose ?? 'walk').toLowerCase();

      if (kind === 'duckling' || kind === 'duck' || kind === 'mallard' || kind === 'waterfowl' || kind === 'goose') {
        const isDuckling = kind === 'duckling';
        const isMallard = kind === 'mallard' || Boolean(opts.mallard);
        const isSplash = poseName === 'splash' || poseName === 'hop' || poseName === 'jump';
        const isQuack = poseName === 'quack' || isSplash;
        const lookUp = poseName === 'lookup' || poseName === 'look_up' || poseName === 'curious' || isQuack;

        const bodyCol = opts.color ?? (isDuckling ? '#fff2b0' : isMallard ? '#d8d2c8' : '#f9fbfe');
        const bodyShad = opts.shadow ?? s.mix(bodyCol, isDuckling ? '#c4963b' : isMallard ? '#6e6860' : '#7f99bd', 0.38);
        const warmCrest = opts.tint ?? (isDuckling ? '#ffe478' : s.mix(bodyCol, '#eef5fc', 0.35));
        const billCol = opts.bill ?? (isMallard ? '#e5b832' : '#f28b30');
        const inkCol = opts.ink ?? '#3b4a62';

        const hopLift = isSplash ? sz * 0.07 : 0;
        const footY = at[1];
        const bodyY = footY - sz * 0.44 - hopLift;
        const bodyX = at[0];
        const headX = bodyX + facing * sz * (isQuack ? 0.21 : lookUp ? 0.24 : 0.30);
        const headY = bodyY - sz * (isQuack ? 0.42 : lookUp ? 0.38 : 0.30);
        const headR = sz * (isDuckling ? 0.235 : 0.185);
        const cBox = [Math.round(bodyX - sz * 0.65), Math.round(headY - headR * 1.4), Math.round(sz * 1.3), Math.round(footY - headY + headR * 1.8)];

        // Wet asphalt reflection + concentric elliptical ripple rings (`水紋` + `水しぶき` like [img-183]!)
        if (opts.wet || opts.reflection || isSplash) {
          s.fill({ ellipse: [bodyX, footY + sz * 0.20, sz * 0.34, sz * 0.22, 0] }, {
            color: bodyCol, to: bodyShad, opacity: 0.28, softEdge: Math.max(2, sz * 0.08),
          });
          s.fill({ ellipse: [bodyX + facing * sz * 0.10, footY + sz * 0.05, sz * 0.16, sz * 0.05, 0] }, {
            color: billCol, opacity: 0.32, softEdge: 1.5,
          });
          for (const rk of isSplash ? [0.46, 0.78, 1.12] : [0.58, 0.92]) {
            s.stroke({ ellipse: [bodyX, footY + 1, sz * rk, sz * rk * 0.24, 0] }, {
              width: Math.max(0.8, sz * 0.02), color: '#eef7ff', opacity: rk < 0.8 ? 0.58 : 0.30, broken: 0.20,
            });
          }
          if (isSplash) {
            // Joyful flying splash arcs & crystalline droplets (`水しぶき`)!
            for (const sgn of [-1, 1]) {
              const arc = sampleOpen([
                [bodyX + sgn * sz * 0.14, footY],
                [bodyX + sgn * sz * 0.34, footY - sz * 0.18],
                [bodyX + sgn * sz * 0.48, footY - sz * 0.08],
              ], 1.5);
              s.stroke(arc, { width: Math.max(1.0, sz * 0.026), color: '#f2f9ff', opacity: 0.82, taper: [0.8, 0.6, 0.1] });
              for (const [dx, dy, dr] of [[0.38, -0.24, 0.032], [0.54, -0.14, 0.024], [0.26, -0.30, 0.022]]) {
                s.fill({ ellipse: [bodyX + sgn * sz * dx, footY + sz * dy, Math.max(1.1, sz * dr), Math.max(1.4, sz * dr * 1.3), sgn * 0.4] }, {
                  color: '#ffffff', opacity: 0.86,
                });
              }
            }
          }
        } else if (opts.groundShadow !== false) {
          s.fill({ ellipse: [bodyX, footY + 1, sz * 0.36, sz * 0.09, 0] }, { color: '#243044', opacity: 0.36, softEdge: 2 });
        }

        // Webbed orange feet (one kicked joyfully when splashing/hopping!)
        const stepOff = poseName === 'walk' || isSplash ? sz * 0.11 : sz * 0.045;
        const f1Y = footY - (isSplash ? sz * 0.02 : 0);
        const f2Y = footY - (isSplash ? sz * 0.12 : poseName === 'walk' ? sz * 0.035 : 0);
        for (const [fx, fy, lift] of [[bodyX - facing * stepOff, f1Y, 0], [bodyX + facing * stepOff, f2Y, isSplash ? 2.2 : 1]]) {
          s.stroke([[fx - facing * sz * 0.03, bodyY + sz * 0.18], [fx, fy - sz * 0.02]], { width: Math.max(1.4, sz * 0.046), color: billCol });
          const web = [
            [fx - facing * sz * 0.05, fy],
            [fx + facing * sz * 0.16, fy - lift * sz * 0.015],
            [fx + facing * sz * 0.11, fy - sz * 0.05 - lift * sz * 0.01],
          ];
          s.fill(web, { color: billCol, to: s.mix(billCol, '#a84210', 0.32) });
        }

        // Plump seamless body + neck + round downy head + fluffy crown/tail down tufts (`綿毛の房`, [img-183]!)
        const tailTip = [bodyX - facing * sz * 0.48, bodyY - sz * 0.15];
        const parts = [
          { lobe: [bodyX, bodyY, sz * 0.36, sz * 0.25, -facing * 0.10] },
          { tube: [[bodyX + facing * sz * 0.16, bodyY - sz * 0.06, sz * 0.17], [headX, headY, headR * 0.92]] },
          { circle: [headX, headY, headR] },
          { lobe: [headX - facing * headR * 0.18, headY + headR * 0.24, headR * 0.68, headR * 0.52, 0] },
          { poly: [[headX - facing * headR * 0.10, headY - headR * 0.82], [headX - facing * headR * 0.42, headY - headR * 1.18], [headX - facing * headR * 0.48, headY - headR * 0.68]] },
          { poly: [[bodyX - facing * sz * 0.22, bodyY - sz * 0.17], tailTip, [bodyX - facing * sz * 0.24, bodyY + sz * 0.10]] },
          { poly: [[bodyX - facing * sz * 0.26, bodyY - sz * 0.08], [tailTip[0] + facing * sz * 0.04, tailTip[1] - sz * 0.07], [bodyX - facing * sz * 0.28, bodyY + sz * 0.04]] },
        ];
        if (poseName === 'flap' || poseName === 'fluff' || isSplash) {
          parts.push({ lobe: [bodyX - facing * sz * 0.05, bodyY - sz * 0.20, sz * 0.26, sz * 0.12, -facing * 0.62] });
        }

        const softDownInk = isDuckling ? s.mix(bodyShad, '#8c5a2b', 0.48) : inkCol;
        s.sculpt({
          parts,
          light: opts.light ?? -60,
          shadow: bodyShad,
          sss: isDuckling ? '#ffd26a' : s.mix(bodyCol, '#f2b880', 0.35),
          waterEdge: 0.34,
          rim: '#ffffff',
          ink: { color: softDownInk, width: Math.max(0.82, sz * 0.019), role: isDuckling ? 'fur' : 'feather', colorTrace: 0.88 },
        }, (l) => {
          l.fill([[bodyX - sz, headY - sz], [bodyX + sz, headY - sz], [bodyX + sz, footY + sz], [bodyX - sz, footY + sz]], {
            color: bodyCol, to: warmCrest, mura: 0.10,
          });
          // Soft rosy cheek blush on duckling + layered wing feather curves
          l.glaze({ at: [headX + facing * headR * 0.08, headY + headR * 0.22], radius: [headR * 0.38, headR * 0.24], color: '#f5a594', strength: 0.22, blend: 'multiply' });
          l.stroke(sampleOpen([
            [bodyX + facing * sz * 0.08, bodyY - sz * 0.06],
            [bodyX - facing * sz * 0.12, bodyY + sz * 0.06],
            [bodyX - facing * sz * 0.28, bodyY - sz * 0.02],
          ], 1.8), { width: Math.max(0.85, sz * 0.022), color: bodyShad, opacity: 0.85 });
          if (!isDuckling) {
            if (isMallard) {
              // Mallard drake markings: bottle-green iridescent head, white neck ring, chestnut breast & soft cobalt speculum feather band!
              l.fill({ ellipse: [headX, headY, headR * 1.24, headR * 1.16, 0] }, { color: '#1d5c46', to: '#12382c', softEdge: 1.2, crisp: true });
              l.fill({ ellipse: [headX + facing * headR * 0.16, headY - headR * 0.24, headR * 0.45, headR * 0.28, -0.2] }, { color: '#398a6c', opacity: 0.55, softEdge: 1.5, crisp: true });
              const ringY = headY + headR * 0.92;
              l.stroke([[headX - headR * 0.65, ringY], [headX + headR * 0.65, ringY + sz * 0.02]], { width: Math.max(1.5, sz * 0.036), color: '#f8fafc', opacity: 0.92 });
              l.fill({ ellipse: [bodyX + facing * sz * 0.20, bodyY - sz * 0.04, sz * 0.16, sz * 0.18, facing * 0.2] }, { color: '#7c4332', opacity: 0.85, softEdge: 2.0, crisp: true });
              const specPoly = sampleClosed([
                [bodyX - facing * sz * 0.04, bodyY - sz * 0.03],
                [bodyX - facing * sz * 0.23, bodyY - sz * 0.01],
                [bodyX - facing * sz * 0.26, bodyY + sz * 0.06],
                [bodyX - facing * sz * 0.07, bodyY + sz * 0.04],
              ], 1.4);
              l.fill(specPoly, { color: '#2856a8', to: '#1b356e', opacity: 0.88, softEdge: 0.9, crisp: true });
              l.stroke([specPoly[0], specPoly[1]], { width: Math.max(0.8, sz * 0.016), color: '#f4f8ff', opacity: 0.85 });
            }
            l.stroke(sampleOpen([
              [bodyX - facing * sz * 0.02, bodyY - sz * 0.01],
              [bodyX - facing * sz * 0.22, bodyY + sz * 0.03],
              [bodyX - facing * sz * 0.34, bodyY - sz * 0.05],
            ], 1.8), { width: Math.max(0.8, sz * 0.018), color: bodyShad, opacity: 0.72 });
          }
        });

        const billTilt = isQuack ? -0.50 : lookUp ? -0.28 : 0.05;
        const bAng = facing > 0 ? billTilt : Math.PI - billTilt;
        const bx = headX + Math.cos(bAng) * headR * 0.78;
        const by = headY + Math.sin(bAng) * headR * 0.78;
        if (isQuack) {
          // Clean 4-point rounded duck upper & lower mandibles with pink tongue interior (zero self-crossing!)
          const ux = Math.cos(bAng), uy = Math.sin(bAng);
          const nx = -uy, ny = ux;
          const upAng = bAng - facing * 0.22;
          const loAng = bAng + facing * 0.20;
          const upTip = [bx + Math.cos(upAng) * headR * 0.82, by + Math.sin(upAng) * headR * 0.82];
          const loTip = [bx + Math.cos(loAng) * headR * 0.70, by + Math.sin(loAng) * headR * 0.70];
          s.fill([[bx, by], upTip, loTip], { color: '#d9656c' });
          const upPoly = [
            [bx - nx * headR * 0.28, by - ny * headR * 0.28],
            [bx + Math.cos(upAng) * headR * 0.45 - nx * headR * 0.22, by + Math.sin(upAng) * headR * 0.45 - ny * headR * 0.22],
            upTip,
            [bx + ux * headR * 0.08, by + uy * headR * 0.08],
          ];
          const loPoly = [
            [bx + ux * headR * 0.06, by + uy * headR * 0.06],
            loTip,
            [bx + Math.cos(loAng) * headR * 0.40 + nx * headR * 0.18, by + Math.sin(loAng) * headR * 0.40 + ny * headR * 0.18],
            [bx + nx * headR * 0.22, by + ny * headR * 0.22],
          ];
          s.fill(upPoly, { color: billCol, to: s.mix(billCol, '#b54912', 0.25) });
          s.fill(loPoly, { color: s.mix(billCol, '#c45218', 0.25) });
          s.stroke(upPoly, { width: Math.max(0.75, sz * 0.017), color: s.mix(billCol, '#4a2010', 0.50) });
          s.stroke(loPoly, { width: Math.max(0.75, sz * 0.017), color: s.mix(billCol, '#4a2010', 0.50) });
        } else {
          const bTip = [bx + Math.cos(bAng) * headR * 0.72, by + Math.sin(bAng) * headR * 0.72];
          const billPoly = sampleClosed([
            [bx - Math.sin(bAng) * headR * 0.34, by + Math.cos(bAng) * headR * 0.34],
            bTip,
            [bx + Math.sin(bAng) * headR * 0.30, by - Math.cos(bAng) * headR * 0.30],
          ], 1.4);
          s.fill(billPoly, { color: billCol, to: s.mix(billCol, '#b54912', 0.3) });
          s.stroke(billPoly, { width: Math.max(0.75, sz * 0.02), color: s.mix(billCol, '#4a2010', 0.55) });
        }

        const ex = headX + facing * headR * 0.30;
        const ey = headY - headR * (lookUp ? 0.18 : 0.08);
        const er = Math.max(1.5, headR * 0.22);
        s.fill({ circle: [ex, ey, er] }, { color: '#1e2230' });
        s.fill({ circle: [ex + facing * er * 0.28, ey - er * 0.32, Math.max(0.75, er * 0.44)] }, { color: '#ffffff' });
        return { at, head: [headX, headY], size: sz, box: cBox };
      }

      if (kind === 'owl' || kind === 'snowy_owl' || kind === 'snowy-owl' || kind === 'bird') {
        const isOwl = kind.includes('owl');
        const wantSnowy = kind.includes('snow') || Boolean(opts.snowy) || /snow/i.test(String(opts.variant ?? opts.breed ?? ''));
        const pCol = opts.color ?? (wantSnowy ? '#f5f6fb' : isOwl ? '#9c8372' : '#eef2f8');
        const isSnowy = wantSnowy || colorLum(pCol) > 0.74;
        // Auto-guarantee rich plumage contrast even when snowy white (`#efe7dc` / `#ffffff`) is passed!
        const mantleCol = isSnowy ? s.mix(pCol, '#867e92', 0.30) : s.mix(pCol, '#4a3d46', 0.24);
        const pShad = opts.shadow ?? (isSnowy ? s.mix(pCol, '#5b566c', 0.46) : s.mix(pCol, '#342b38', 0.50));
        const pDeep = s.mix(pShad, '#221e2e', 0.42);
        const bellyCol = opts.belly ?? (isSnowy ? '#ffffff' : '#f6eee2');
        const inkCol = opts.ink ?? (isSnowy ? '#433d4f' : '#322729');

        if (poseName === 'fly' || poseName === 'glide') {
          const span = sz;
          const wingPoly = sampleClosed([
            [at[0] - span * 0.52, at[1] - span * 0.16],
            [at[0] - span * 0.16, at[1] - span * 0.04],
            [at[0], at[1] - span * 0.10],
            [at[0] + span * 0.16, at[1] - span * 0.04],
            [at[0] + span * 0.52, at[1] - span * 0.20],
            [at[0] + span * 0.18, at[1] + span * 0.08],
            [at[0], at[1] + span * 0.16],
            [at[0] - span * 0.18, at[1] + span * 0.08],
          ], 2);
          s.fill(wingPoly, { color: pCol, to: pShad });
          s.stroke(wingPoly, { width: Math.max(0.8, sz * 0.022), color: inkCol, autoTrace: 0.72 });
          return { at, size: sz, box: [Math.round(at[0] - span * 0.55), Math.round(at[1] - span * 0.25), Math.round(span * 1.1), Math.round(span * 0.5)] };
        }

        const perchY = at[1];
        const bodyCy = perchY - sz * 0.43;
        const headCx = at[0] + facing * sz * 0.03;
        const headCy = perchY - sz * 0.77;
        const headR = sz * (isOwl ? 0.245 : 0.175);
        const softInk = opts.ink ?? (isSnowy ? s.mix(pShad, '#4a4358', 0.35) : '#322729');
        const cBox = [Math.round(at[0] - sz * 0.46), Math.round(headCy - headR * 1.45), Math.round(sz * 0.92), Math.round(sz * 1.18)];

        // Back tail feathers drawn BEHIND perch/forearm so both talons grip cleanly in front!
        const tailPoly = sampleClosed([
          [at[0] - facing * sz * 0.15, perchY - sz * 0.12],
          [at[0] - facing * sz * 0.23, perchY + sz * 0.17],
          [at[0] - facing * sz * 0.11, perchY + sz * 0.18],
          [at[0] - facing * sz * 0.04, perchY - sz * 0.08],
        ], 1.5);
        s.fill(tailPoly, { color: mantleCol, to: pShad });
        s.stroke(tailPoly, { width: Math.max(0.8, sz * 0.013), color: softInk, opacity: 0.65, autoTrace: 0.8 });

        const parts = [
          { lobe: [at[0], bodyCy, sz * 0.285, sz * 0.385, facing * 0.07] },
          { circle: [headCx, headCy, headR] },
        ];
        if (isOwl && (opts.earTufts ?? !isSnowy)) {
          parts.push({ poly: [[headCx - headR * 0.72, headCy - headR * 0.52], [headCx - headR * 1.12, headCy - headR * 1.16], [headCx - headR * 0.26, headCy - headR * 0.84]] });
          parts.push({ poly: [[headCx + headR * 0.72, headCy - headR * 0.52], [headCx + headR * 1.12, headCy - headR * 1.16], [headCx + headR * 0.26, headCy - headR * 0.84]] });
        }

        s.sculpt({
          parts,
          light: opts.light ?? -55,
          shadow: pShad,
          shadow2: pDeep,
          waterEdge: 0.36,
          rim: '#fffdf8',
          ink: { color: softInk, width: Math.max(0.82, sz * 0.014), role: 'feather', colorTrace: 0.88 },
        }, (l) => {
          l.fill([[at[0] - sz, headCy - sz], [at[0] + sz, headCy - sz], [at[0] + sz, perchY + sz], [at[0] - sz, perchY + sz]], {
            color: pCol, to: mantleCol, mura: 0.16,
          });
          // Soft luminous breast plumage
          l.fill({ ellipse: [at[0] + facing * sz * 0.055, bodyCy + sz * 0.04, sz * 0.20, sz * 0.29, 0] }, {
            color: bellyCol, to: s.mix(bellyCol, pShad, 0.16), softEdge: sz * 0.045, crisp: true,
          });

          if (isOwl) {
            // Unified heart-shaped owl facial disc (`ハート型顔盤` — single organic disc + outer C-rims, ZERO intersecting eyeglass circles!)
            const heartDisc = sampleClosed([
              [headCx, headCy - headR * 0.18],
              [headCx + headR * 0.44, headCy - headR * 0.44],
              [headCx + headR * 0.82, headCy + headR * 0.04],
              [headCx + headR * 0.56, headCy + headR * 0.54],
              [headCx, headCy + headR * 0.62],
              [headCx - headR * 0.56, headCy + headR * 0.54],
              [headCx - headR * 0.82, headCy + headR * 0.04],
              [headCx - headR * 0.44, headCy - headR * 0.44],
            ], 1.6);
            l.fill(heartDisc, { color: bellyCol, to: s.mix(bellyCol, pShad, 0.16), softEdge: 1.6, crisp: true });
            for (const sgn of [-1, 1]) {
              const outerRim = sampleOpen([
                [headCx + sgn * headR * 0.28, headCy - headR * 0.36],
                [headCx + sgn * headR * 0.78, headCy - headR * 0.08],
                [headCx + sgn * headR * 0.68, headCy + headR * 0.42],
                [headCx + sgn * headR * 0.24, headCy + headR * 0.58],
              ], 1.5);
              l.stroke(outerRim, {
                width: Math.max(0.8, sz * 0.013), color: pShad, opacity: 0.52, broken: 0.32, taper: [0.25, 1.0, 0.3],
              });
            }
          }

          // 3-Tier Shingled Wing Coverts & Primary Feathers (`雨覆・風切羽`) — soft painterly U-scallops, not dark zigzags!
          const wingCx = at[0] - facing * sz * 0.11;
          const wingPoly = sampleClosed([
            [wingCx + facing * sz * 0.07, bodyCy - sz * 0.24],
            [wingCx - facing * sz * 0.18, bodyCy - sz * 0.12],
            [wingCx - facing * sz * 0.20, bodyCy + sz * 0.17],
            [wingCx - facing * sz * 0.09, perchY - sz * 0.03],
            [wingCx + facing * sz * 0.05, bodyCy + sz * 0.12],
          ], 1.8);
          l.fill(wingPoly, { color: mantleCol, to: pShad, mura: 0.16 });
          for (let row = 0; row < 3; row++) {
            const ry = bodyCy - sz * 0.12 + row * sz * 0.105;
            const cols = 3 - (row === 2 ? 1 : 0);
            for (let c = 0; c < cols; c++) {
              const fx = wingCx - facing * sz * (0.13 - c * 0.065);
              l.fill({ ellipse: [fx, ry, sz * 0.036, sz * 0.052, -facing * 0.14] }, {
                color: row === 2 ? pShad : s.mix(bellyCol, mantleCol, 0.42), softEdge: 0.8,
              });
              const tipArc = sampleOpen([
                [fx - sz * 0.030, ry + sz * 0.010],
                [fx, ry + sz * 0.048],
                [fx + sz * 0.030, ry + sz * 0.010],
              ], 1.2);
              l.stroke(tipArc, { width: Math.max(0.7, sz * 0.011), color: pShad, opacity: 0.55 });
            }
          }
          l.stroke(wingPoly, { width: Math.max(0.8, sz * 0.014), color: softInk, opacity: 0.58, autoTrace: 0.78 });

          // Delicate barred chevrons (`斑紋`) across owl breast & flanks
          if (isOwl) {
            const barPts = [[-0.08, -0.04], [-0.05, 0.06], [0.02, -0.02], [0.05, 0.07], [0.11, -0.04], [0.14, 0.04], [0.20, 0.0]];
            for (const [my, mxOff] of barPts) {
              const sx = at[0] + facing * sz * (0.055 + mxOff);
              const sy = bodyCy + sz * my;
              l.stroke(sampleOpen([[sx - sz * 0.022, sy - sz * 0.006], [sx, sy + sz * 0.012], [sx + sz * 0.022, sy - sz * 0.006]], 1.2), {
                width: Math.max(0.75, sz * 0.011), color: pShad, opacity: isSnowy ? 0.52 : 0.48,
              });
            }
          }
        });

        // Both feathered tarsus legs (`羽毛に覆われた足`) tucked high under breast + 3 curved dark-slate raptor talons gripping perch!
        for (const ox of [-sz * 0.080, sz * 0.088]) {
          const lx = at[0] + facing * sz * 0.02 + ox;
          s.fill({ ellipse: [lx, perchY - sz * 0.056, sz * 0.048, sz * 0.044, 0] }, { color: bellyCol, to: pShad, softEdge: 1.6, crisp: true });
          for (const tx of [-sz * 0.026, 0, sz * 0.026]) {
            const toeBase = [lx + tx * 0.42, perchY - sz * 0.018];
            const toeMid = [lx + tx * 0.80, perchY + sz * 0.004];
            const clawTip = [lx + tx * 0.94 + facing * sz * 0.006, perchY + sz * 0.036];
            s.stroke([toeBase, toeMid], { width: Math.max(1.1, sz * 0.017), color: isSnowy ? s.mix(bellyCol, pShad, 0.30) : '#a87d46', taper: [1.0, 0.7] });
            s.stroke(sampleOpen([toeMid, [clawTip[0], (toeMid[1] + clawTip[1]) * 0.5], clawTip], 1.4), {
              width: Math.max(1.05, sz * 0.016), color: '#211e28', taper: [1.0, 0.7, 0.12],
            });
          }
        }

        if (isOwl) {
          // True Round Raptor Amber-Gold Eyes (dark orbital rim + radial amber-gold iris + round pupil + sky catchlight — ZERO human cat-eyelashes or white sclera corners!)
          const eyeCol = opts.eyeColor ?? '#f2b42e';
          const eyeWarm = s.mix(eyeCol, '#bf6a12', 0.48);
          const eyeGlow = s.mix(eyeCol, '#fffbe0', 0.55);
          for (const sideSgn of [-1, 1]) {
            const ex = headCx + sideSgn * headR * 0.36;
            const ey = headCy + headR * 0.05;
            const er = Math.max(2.2, headR * 0.22);
            s.fill({ circle: [ex, ey, er * 1.16] }, { color: '#241e28', crisp: true });
            s.fill({ circle: [ex, ey, er] }, { color: eyeWarm, to: eyeGlow, radial: true, crisp: true });
            s.fill({ ellipse: [ex, ey + er * 0.26, er * 0.72, er * 0.46, 0] }, { color: eyeGlow, opacity: 0.72, softEdge: 0.8, crisp: true });
            s.fill({ circle: [ex + facing * er * 0.05, ey, er * 0.52] }, { color: '#141118', crisp: true });
            s.fill({ ellipse: [ex, ey - er * 0.48, er * 0.92, er * 0.36, 0] }, { color: '#1c1622', opacity: 0.38, crisp: true });
            s.fill({ circle: [ex - sideSgn * er * 0.28, ey - er * 0.28, Math.max(0.85, er * 0.28)] }, { color: '#ffffff', crisp: true });
            s.fill({ circle: [ex + sideSgn * er * 0.26, ey + er * 0.28, Math.max(0.55, er * 0.14)] }, { color: '#fff8d8', opacity: 0.82, crisp: true });
            // Feathered supercilium brow ridge (`眉斑`) angling naturally toward beak
            s.stroke(sampleOpen([
              [ex + sideSgn * er * 1.12, ey - er * 0.78],
              [ex, ey - er * 1.06],
              [headCx + sideSgn * headR * 0.09, headCy + headR * 0.02],
            ], 1.4), { width: Math.max(1.1, sz * 0.019), color: s.mix(bellyCol, mantleCol, 0.55), taper: [0.35, 1.0, 0.45] });
          }
          const bx = headCx + facing * headR * 0.03;
          const by = headCy + headR * 0.14;
          // Cere (`蝋膜`) + curved hooked raptor beak with dorsal highlight
          s.fill({ ellipse: [bx, by - headR * 0.02, headR * 0.13, headR * 0.07, 0] }, { color: '#7a7282' });
          const beakPoly = sampleClosed([
            [bx - headR * 0.12, by],
            [bx + headR * 0.12, by],
            [bx + facing * headR * 0.04, by + headR * 0.32],
          ], 1.2);
          s.fill(beakPoly, { color: '#4d4450', to: '#241e28' });
          s.stroke([[bx, by + headR * 0.02], [bx + facing * headR * 0.02, by + headR * 0.26]], {
            width: Math.max(0.7, sz * 0.012), color: '#a8a0b2', opacity: 0.75,
          });
        } else {
          const ex = headCx + facing * headR * 0.30;
          const ey = headCy - headR * 0.05;
          const er = Math.max(1.4, headR * 0.22);
          s.fill({ circle: [ex, ey, er] }, { color: '#1e202c' });
          s.fill({ circle: [ex + facing * er * 0.26, ey - er * 0.28, Math.max(0.7, er * 0.40)] }, { color: '#ffffff' });
          const bx = headCx + facing * headR * 0.85;
          s.fill([[bx - facing * headR * 0.18, headCy - headR * 0.14], [bx + facing * headR * 0.42, headCy + headR * 0.04], [bx - facing * headR * 0.18, headCy + headR * 0.16]], {
            color: opts.bill ?? '#e09a3e',
          });
        }
        return { at, head: [headCx, headCy], size: sz, box: cBox };
      }

      // Quadruped (`fox` / `cat` / `dog`) — seamless `s.sculpt` union using `s.pose` skeleton (ZERO puppet ball-joints!)
      const furCol = opts.color ?? (kind === 'fox' ? '#d4693b' : '#e09a54');
      const furShad = opts.shadow ?? s.mix(furCol, '#3e2738', 0.46);
      const creamCol = opts.cream ?? '#f9f1e6';
      const inkCol = opts.ink ?? '#3b2426';
      const skel = s.pose({ kind: kind === 'cat' ? 'cat' : 'fox', at, height: sz, facing, pose: poseName, angles: opts.angles });
      const j = skel.joints;
      if (opts.groundShadow !== false) {
        s.fill({ ellipse: [at[0], at[1] + 1, sz * 0.62, sz * 0.11, 0] }, { color: '#1e2436', opacity: 0.40, softEdge: 2.5 });
      }
      const hr = skel.headRadius;
      const isSit = poseName === 'sit';
      const muzzleTip = [j.snout[0] + facing * hr * 0.24, j.snout[1] - hr * 0.04];
      const haunchCenter = [j.hip[0] + facing * sz * 0.04, isSit ? at[1] - sz * 0.20 : j.hip[1] + sz * 0.06];
      const tailPlume = [
        [j.hip[0] - facing * sz * 0.04, isSit ? at[1] - sz * 0.14 : j.hip[1], sz * 0.10],
        [j.tail1[0], isSit ? at[1] - sz * 0.24 : j.tail1[1], sz * 0.175],
        [j.tail2[0], isSit ? at[1] - sz * 0.42 : j.tail2[1], sz * 0.185],
        [j.tail3[0], isSit ? at[1] - sz * 0.58 : j.tail3[1], sz * 0.075],
      ];
      const parts = [
        { tube: skel.spines.torso },
        { tube: skel.spines.neck },
        { tube: skel.spines.frontL },
        { tube: skel.spines.frontR },
        ...(isSit
          ? [
              { ellipse: [haunchCenter[0], haunchCenter[1], sz * 0.24, sz * 0.21, facing * -0.22] },
              { ellipse: [haunchCenter[0] + facing * sz * 0.12, at[1] - sz * 0.055, sz * 0.11, sz * 0.055, 0] },
            ]
          : [{ tube: skel.spines.hindL }, { tube: skel.spines.hindR }]),
        { tube: tailPlume },
        { ellipse: [j.head[0], j.head[1], hr * 1.04, hr * 0.92, 0] },
        // Tapered vulpine/feline muzzle + fluffy cheek ruff (`頬毛`)
        { poly: [[j.head[0] + facing * hr * 0.12, j.head[1] - hr * 0.56], muzzleTip, [j.head[0] + facing * hr * 0.08, j.head[1] + hr * 0.68]] },
        { poly: [[j.head[0] - facing * hr * 0.25, j.head[1] + hr * 0.12], [j.head[0] - facing * hr * 1.12, j.head[1] + hr * 0.46], [j.head[0] - facing * hr * 0.22, j.head[1] + hr * 0.82]] },
        // Plush chest ruff (`胸毛`)
        { ellipse: [j.chest[0] + facing * sz * 0.10, j.chest[1] + sz * 0.04, sz * 0.16, sz * 0.19, facing * 0.2] },
        // Pointed ears (`耳`)
        { poly: [[j.head[0] - facing * hr * 0.56, j.head[1] - hr * 0.52], [j.head[0] - facing * hr * 0.84, j.head[1] - hr * 1.72], [j.head[0] - facing * hr * 0.04, j.head[1] - hr * 0.88]] },
        { poly: [[j.head[0] + facing * hr * 0.08, j.head[1] - hr * 0.82], [j.head[0] + facing * hr * 0.36, j.head[1] - hr * 1.64], [j.head[0] + facing * hr * 0.62, j.head[1] - hr * 0.48]] },
      ];
      s.sculpt({
        parts,
        light: opts.light ?? -55,
        shadow: furShad,
        sss: s.mix(furCol, '#ff9a68', 0.42),
        waterEdge: 0.36,
        ink: { color: inkCol, width: Math.max(0.92, sz * 0.019), role: 'fur', colorTrace: 0.82 },
      }, (l) => {
        l.fill([[at[0] - sz * 1.6, at[1] - sz * 1.6], [at[0] + sz * 1.6, at[1] - sz * 1.6], [at[0] + sz * 1.6, at[1] + sz * 0.4], [at[0] - sz * 1.6, at[1] + sz * 0.4]], {
          color: furCol, to: furShad, mura: 0.16,
        });
        // Dark espresso ear tips (`耳先の黒毛`) & inner cream fluff (`耳の内毛`)
        if (kind === 'fox') {
          l.fill([[j.head[0] - facing * hr * 0.72, j.head[1] - hr * 1.18], [j.head[0] - facing * hr * 0.86, j.head[1] - hr * 1.74], [j.head[0] - facing * hr * 0.34, j.head[1] - hr * 1.32]], {
            color: '#2b2028', crisp: true,
          });
          l.fill([[j.head[0] + facing * hr * 0.22, j.head[1] - hr * 1.24], [j.head[0] + facing * hr * 0.38, j.head[1] - hr * 1.66], [j.head[0] + facing * hr * 0.50, j.head[1] - hr * 1.12]], {
            color: '#2b2028', crisp: true,
          });
        }
        l.fill([[j.head[0] - facing * hr * 0.50, j.head[1] - hr * 0.65], [j.head[0] - facing * hr * 0.72, j.head[1] - hr * 1.38], [j.head[0] - facing * hr * 0.16, j.head[1] - hr * 0.88]], {
          color: creamCol, opacity: 0.86, softEdge: 0.8, crisp: true,
        });
        // Cream lower-muzzle & cheek ruff (`頬から顎の白毛`) + plush cream chest bib (`胸の白毛`) + fluffy cream tail tip (`尻尾先の白毛`)!
        l.fill({ ellipse: [j.head[0] + facing * hr * 0.32, j.head[1] + hr * 0.38, hr * 0.78, hr * 0.42, facing * -0.15] }, {
          color: creamCol, softEdge: 1.4, crisp: true,
        });
        l.fill({ ellipse: [j.chest[0] + facing * sz * 0.02, j.chest[1] + sz * 0.06, sz * 0.13, sz * 0.21, facing * -0.24] }, {
          color: creamCol, softEdge: 1.8, crisp: true,
        });
        const tTipY = isSit ? at[1] - sz * 0.54 : j.tail3[1];
        l.fill({ ellipse: [j.tail3[0] * 0.75 + j.tail2[0] * 0.25, tTipY, sz * 0.14, sz * 0.13, -facing * 0.35] }, {
          color: creamCol, softEdge: 2.0, crisp: true,
        });
        // Dark velvet fox stockings (`足先の黒毛`)
        if (kind === 'fox') {
          const paws = isSit ? [j.pawFL, j.pawFR, [haunchCenter[0] + facing * sz * 0.10, at[1]]] : [j.pawFL, j.pawFR, j.pawBL, j.pawBR];
          for (const paw of paws) {
            if (paw) l.fill({ ellipse: [paw[0], paw[1] - sz * 0.06, sz * 0.075, sz * 0.11, 0] }, { color: '#281d24', crisp: true });
          }
        }
      });
      // Post-sculpt pure cream cheek ruff & plush chest bib (`頬と胸の白毛` — stays crisp cream without orange form-shadow muddying!)
      if (kind === 'fox') {
        const creamShad = s.mix(creamCol, '#b8b4cc', 0.28);
        const cheekPoly = sampleClosed([
          [muzzleTip[0] - facing * hr * 0.12, muzzleTip[1] + hr * 0.08],
          [j.head[0] + facing * hr * 0.18, j.head[1] + hr * 0.22],
          [j.head[0] - facing * hr * 0.72, j.head[1] + hr * 0.46],
          [j.head[0] - facing * hr * 0.08, j.head[1] + hr * 0.76],
          [j.head[0] + facing * hr * 0.48, j.head[1] + hr * 0.52],
        ], 1.5);
        s.fill(cheekPoly, { color: creamCol, to: creamShad, crisp: true });
        const bibCenter = [j.neck[0] * 0.42 + j.chest[0] * 0.58 + facing * sz * 0.06, j.neck[1] * 0.35 + j.chest[1] * 0.65 + sz * 0.02];
        const bibPoly = sampleClosed([
          [bibCenter[0] + facing * sz * 0.02, bibCenter[1] - sz * 0.14],
          [bibCenter[0] + facing * sz * 0.11, bibCenter[1] - sz * 0.02],
          [bibCenter[0] + facing * sz * 0.06, bibCenter[1] + sz * 0.15],
          [bibCenter[0] - facing * sz * 0.08, bibCenter[1] + sz * 0.08],
          [bibCenter[0] - facing * sz * 0.06, bibCenter[1] - sz * 0.06],
        ], 1.5);
        s.fill(bibPoly, { color: creamCol, to: creamShad, crisp: true });
      }
      s.fill({ circle: [muzzleTip[0], muzzleTip[1], Math.max(1.6, hr * 0.15)] }, { color: '#241c22' });
      const ex = j.head[0] + facing * hr * 0.38, ey = j.head[1] - hr * 0.06;
      s.iris([ex, ey], { rx: Math.max(2, hr * 0.24), ry: Math.max(1.8, hr * 0.18), color: '#e6a02e', shape: 'slit', lashColor: inkCol });
      const cBox = [Math.round(at[0] - sz * 0.9), Math.round(at[1] - sz * 1.25), Math.round(sz * 1.8), Math.round(sz * 1.35)];
      return { at, joints: j, size: sz, box: cBox };
    }

    function flock(s, opts = {}) {
      const kind = opts.species ?? opts.kind ?? 'duckling';
      const baseSz = Number(opts.size ?? 52);
      const items = Array.isArray(opts.items ?? opts.points) ? (opts.items ?? opts.points) : [];
      const poses = ['lookup', 'walk', 'splash', 'quack'];
      return items.map((it, idx) => {
        if (Array.isArray(it)) {
          const rawSz = it[2];
          const itemSz = rawSz === undefined ? baseSz : (Number(rawSz) <= 4 ? baseSz * Number(rawSz) : Number(rawSz));
          return creature(s, {
            ...opts,
            species: kind,
            kind,
            at: [it[0], it[1]],
            size: itemSz,
            pose: it[3] ?? poses[idx % poses.length],
            facing: it[4] ?? (idx % 2 === 0 ? 1 : -1) * Number(opts.facing ?? 1),
          });
        }
        return creature(s, { ...opts, species: kind, kind, pose: poses[idx % poses.length], ...it });
      });
    }

    return { creature, flock };
  }
