// Favilla paint engine — atmospheric & painterly effects (rays, billow, knife, smudge, mist, beam, water, foliage, glaze, motes, dabs, dropShadow).
  function materialMarks(kind, w, h, rand, opts, face, dome, sunX, horizon) {
    const base = parseColor(opts.color ?? materialColors[kind]);
    const shadow = parseColor(opts.shadowColor ?? mixRgb(base, [20, 21, 34], 0.65));
    const lit = parseColor(opts.litColor ?? mixRgb(base, [255, 240, 186], 0.59));
    const tone = t => mixRgb(base, t < 0 ? shadow : lit, clamp(Math.abs(t)));
    const [lx, ly] = paintDirection(opts.light, [-Math.SQRT1_2, -Math.SQRT1_2]);
    const count = (v, min = 1) => clamp(Math.round(v), min, 256);
    const patch = (x, y, rx, ry, color, z) => face(materialRing(rand, x, y, rx, ry, 9, 0.4), color, z);
    const ground = color => face([[0, 0], [w, 0], [w, h], [0, h]], color, 0.18);
    if (kind === 'foliage') {
      const n = count(opts.clusters ?? 18, 0), leaves = count(opts.leavesPerCluster ?? 14, 0);
      const size = Math.max(0.5, opts.leafSize ?? 12), wind = opts.wind ?? [0, 0];
      const sky = parseColor(opts.skyColor ?? mixRgb(base, [157, 194, 213], 0.63));
      const clusters = Array.from({ length: n }, () => {
        const x = rand() * w, y = rand() * h, scale = 0.7 + rand() * 0.55;
        return { x, y, rx: Math.max(size, w / Math.sqrt(n)) * scale, ry: Math.max(size, h / Math.sqrt(n)) * scale * 0.78 };
      }).sort((a, b) => a.y - b.y);
      ground(tone(-0.57));
      for (const { x, y, rx, ry } of clusters) {
        face(materialRing(rand, x, y, rx, ry, 23, 0.22), tone(-0.7 + rand() * 0.23), 0.27);
        dome(x, y, rx * 0.85, ry * 0.85);
        // Backlit leaves recede into the mass. Save the crown-facing fans for last.
        const fan = Array.from({ length: leaves }, () => {
          const a = rand() * 2 * Math.PI, r = Math.sqrt(rand());
          const dx = Math.cos(a), dy = Math.sin(a);
          return { dx, dy, r, sun: dx * lx + dy * ly };
        }).sort((a, b) => a.sun - b.sun);
        for (const { dx, dy, r, sun } of fan) {
          const ax = x + rx * r * dx, ay = y + ry * r * dy;
          const len = size * (0.65 + rand() * 0.8);
          const angle = Math.atan2(dy - 0.2 + wind[1], dx + wind[0]);
          const u = Math.cos(angle) * len, v = Math.sin(angle) * len;
          const p = [ax + u, ay + v], rib = [ax + u * 0.52, ay + v * 0.52];
          const flank = [rib[0] - v * 0.24, rib[1] + u * 0.24];
          face([[ax, ay], flank, p, [rib[0] + v * 0.28, rib[1] - u * 0.28]], tone(sun * 0.65), 0.58);
          face([flank, p, rib], sun > 0.55 ? lit : mixRgb(tone(sun * 0.7), sky, 0.18 + r * 0.29), 0.76);
        }
      }
    } else if (kind === 'bark') {
      const n = count(opts.fissures ?? 16), pitch = w / n, moss = clamp(opts.moss ?? 0.25);
      const mossColor = parseColor(opts.mossColor ?? '#667d4a');
      ground(shadow);
      // Neighbouring plates share a wandering cambium channel, rather than independent noise.
      const seam = i => {
        const phase = rand() * 6.28;
        return Array.from({ length: 25 }, (_, j) => {
          const t = j / 24;
          return [(i + 0.27 * Math.sin(t * 5 + phase) + 0.11 * Math.sin(t * 12 + i)) * pitch, h * t];
        });
      };
      let a = seam(-1);
      for (let i = 0; i <= n + 1; i++) {
        const b = seam(i);
        const strip = f => a.map(([x, y], j) => [x + (b[j][0] - x) * f, y]);
        const plate = (l, r, c, z) => face(strip(l).concat(strip(r).reverse()), c, z);
        plate(0.07, 0.96, tone(rand() * 0.48 - 0.22), 0.63);
        plate(0.03, 0.14, tone(-lx * 0.89), lx < 0 ? 0.48 : 0.38);
        plate(0.88, 0.975, tone(lx * 0.89), lx < 0 ? 0.38 : 0.48);
        const j = 2 + Math.floor(rand() * 14), inner = strip(0.42 + rand() * 0.27);
        const split = inner.slice(j, j + 7);
        face(split.concat(split.map(([x, y], k) => [x + pitch * 0.065 * Math.sin(Math.PI * k / 6), y]).reverse()), tone(-0.67), 0.34);
        if (rand() < moss) for (let k = 0; k < 5; k++) {
          const [x, y] = (lx > 0 ? b : a)[j + k];
          patch(x + Math.sign(-lx) * pitch * rand() * 0.25, y, pitch * (0.13 + rand() * 0.2), h * 0.035, mixRgb(base, mossColor, 0.55 + rand() * 0.44), 0.72);
        }
        a = b;
      }
    } else if (kind === 'masonry') {
      const rows = count(opts.rows ?? 8), cols = count(opts.cols ?? 6), cw = w / cols, rh = h / rows;
      const jitter = clamp(opts.jitter ?? 0.22), wear = clamp(opts.wear ?? 0.3), moss = clamp(opts.moss ?? 0.1);
      ground(parseColor(opts.mortarColor ?? '#4a4640'));
      for (let j = 0; j < rows; j++) {
        let x = -cw * (0.5 * (j % 2));
        for (let i = 0; x < w; i++) {
          const next = cw * (i + 1 - 0.5 * (j % 2) + jitter * (rand() - 0.5));
          const l = x + cw * 0.025, r = next - cw * 0.025, t = (j + 0.04) * rh, b = (j + 0.96) * rh;
          const notch = Math.min(cw, rh) * (0.03 + wear * rand() * 0.31);
          const poly = [[l + notch, t], [r - notch, t], [r, t + notch], [r, b - notch],
            [r - notch, b], [l + notch * 2, b], [l, b - notch], [l, t + notch * 1.5]];
          const pigment = tone(rand() * 0.49 - 0.26), tint = (rand() - 0.5) * 17;
          pigment[0] = clamp(pigment[0] + tint, 0, 255); pigment[2] = clamp(pigment[2] - tint, 0, 255);
          const crown = poly.map(([px, py]) => [px * 0.91 + (l + r) * 0.045, py * 0.85 + (t + b) * 0.075]);
          face(poly, pigment, 0.76);
          for (let k = 0; k < poly.length; k++) {
            const m = (k + 1) % poly.length, dx = poly[m][0] - poly[k][0], dy = poly[m][1] - poly[k][1];
            const facing = (dy * lx - dx * ly) / (Math.hypot(dx, dy) || 1);
            face([poly[k], poly[m], crown[m], crown[k]], mixRgb(pigment, facing > 0 ? lit : shadow, Math.abs(facing) * 0.75), 0.45);
          }
          if (rand() < moss) patch(l + (r - l) * rand(), b - rh * 0.08, cw * 0.14, rh * 0.09, mixRgb(pigment, [99, 119, 74], 0.7), 0.59);
          x = next;
        }
      }
    } else if (kind === 'shingle') {
      const rows = count(opts.rows ?? 10), cols = count(opts.cols ?? 12), cw = w / cols, rh = h / rows;
      const lip = clamp(opts.overlap ?? 0.22), arch = clamp(opts.arch ?? 0.35), wear = clamp(opts.wear ?? 0.2);
      ground(shadow);
      for (let j = rows - 1; j >= -1; j--) for (let i = -1; i <= cols; i++) {
        const x = (i + (j & 1) / 2) * cw, t = j * rh;
        const arc = Array.from({ length: 11 }, (_, k) => {
          const f = k / 10;
          return [x + cw * (0.025 + 0.95 * f), t + rh * (1 + lip - arch * (1 - Math.sin(Math.PI * f)))];
        });
        const pigment = tone(rand() * 0.55 - 0.25);
        face([[arc[0][0], t], [arc[10][0], t], ...arc.slice().reverse()], pigment, 0.5);
        const upper = arc.map(([px, py]) => [px, py - rh * 0.1]);
        face(arc.concat(upper.slice().reverse()), tone(-0.95), 0.16);
        for (let k = 0; k < 10; k++) {
          const facing = -ly + lx * Math.cos(k * Math.PI / 10);
          const p = upper[k], q = upper[k + 1];
          face([p, q, [q[0], q[1] - rh * 0.07], [p[0], p[1] - rh * 0.07]], mixRgb(pigment, lit, clamp(0.23 + facing * 0.4)), 0.85);
        }
        if (rand() < wear) for (let k = 0; k < 3; k++) patch(x + cw * (0.2 + rand() * 0.45), t + rh * (0.6 + rand() * 0.22), cw * 0.09, rh * 0.08, mixRgb(pigment, [164, 168, 126], 0.66), 0.65);
      }
    } else if (kind === 'woven') {
      const pitch = Math.max(2, opts.pitch ?? 6, Math.sqrt(w * h / 100000)), contrast = clamp(opts.contrast ?? 0.14);
      const yarn = t => mixRgb(base, t < 0 ? [0, 0, 0] : [255, 255, 255], clamp(Math.abs(t) * contrast));
      ground(yarn(-1.4));
      // Lay the weft in continuous picks. The warp resurfaces above alternate
      // crossings; the stagger and swollen central fibre make the over/under legible.
      for (let j = -1; j * pitch < h; j++) {
        const y = (j + 0.5) * pitch, phase = rand() * 6.28;
        for (let k = 0; k < 3; k++) {
          const edge = sign => Array.from({length: 25}, (_, i) => [w*i/24,
            y + pitch * (sign * (0.42 - 0.12*k) * (1 + 0.1*Math.sin(phase+i)) - 0.03*k)]);
          face(edge(1).concat(edge(-1).reverse()), yarn(-0.87+k*0.55), 0.23+k*0.15);
        }
        for (let i = j & 1; (i-1) * pitch < w; i += 2) {
          const x = (i + 0.5) * pitch, slub = (0.34 + rand() * 0.13) * pitch;
          for (let k = 0; k < 3; k++) {
            face(materialRing(rand, x - k*pitch*0.025, y, slub*(1-k*0.3), pitch*(0.98-k*0.12), 12),
              yarn(-0.58 + k*0.64 + rand()*0.18), 0.39 + k*0.21);
          }
        }
      }
    } else if (kind === 'waterRipple') {
      const bands = count(opts.bands ?? 28), chop = clamp(opts.chop ?? 0.35);
      const reflect = parseColor(opts.reflectColor ?? '#dfeaf2'), sun = parseColor(opts.sunColor ?? '#fff4d2');
      const far = (Math.max(0,-horizon) / Math.max(1,h-horizon)) ** (1/1.6);
      ground(base);
      for (let j = 0; j < bands; j++) {
        const d = far + (1-far)*(j + 0.25 + rand() * 0.5) / bands, depth = d ** 1.6;
        const y = horizon + (h - horizon) * depth, wave = (0.18 + d) * (h - horizon) / bands;
        const phase = rand() * 6.28;
        for (let x = -w * 0.1; x < w;) {
          const len = w * (0.035 + d * 0.095 + rand() * 0.12), thick = wave * (0.12 + rand() * 0.28);
          const ridge = Array.from({ length: 9 }, (_, k) => {
            const px = x + len * k / 8;
            return [px, y + Math.sin(px * 18 / w + phase) * wave * (0.12 + chop)];
          });
          const glitter = Math.abs(x + len / 2 - sunX) < w * (0.03 + d * 0.17) && rand() > 0.25;
          const pigment = glitter ? mixRgb(reflect, sun, 0.5 + rand() * 0.5) : mixRgb(base, j%3 ? reflect : shadow, 0.1 + rand() * 0.37);
          face(ridge.concat(ridge.map(([px, py], k) => [px, py + thick * Math.sin(Math.PI * k / 8)]).reverse()), pigment, 0.65 + rand() * 0.23);
          x += len + w * (0.005 + chop * rand() * 0.052);
        }
      }
    }
  }
  function createEffects(ctx) {
    const { W, H, tile, seed, random, paper, full, stroke, fill, clipTo, dirOf, bounds, inside, boxOf, resample, polyOf, shapePolygon, regionPolygons, plain, outOfBounds } = ctx;
    /**
     * Volumetric light shafts (`rays: true`) cast from `from: [x, y]` (or a direction word), optionally occluded by a
     * named silhouette layer (`occlude: "spires"`) or dark masses already painted below (`occlude: "below"`). Five
     * radial zoom-accumulate passes give 32-sample crepuscular shafts without per-pixel raymarching.
     */
    function rays(layer, item, done, composite) {
      const rgb = parseColor(item.color ?? '#f2f7ff');
      const strength = clamp(Number(item.strength ?? item.opacity ?? 0.5), 0, 2);
      if (strength <= 0) return;
      const length = clamp(
        Number(item.length ?? (item.radius !== undefined ? Number(item.radius) / Math.max(1, Math.hypot(W, H)) : 0.72)),
        0.08,
        1.35,
      );
      const streak = clamp(Number(item.shafts ?? 0.68), 0, 1);
      const dirPos = {
        up: [W * 0.5, -H * 0.12],
        top: [W * 0.5, -H * 0.12],
        down: [W * 0.5, H * 1.12],
        bottom: [W * 0.5, H * 1.12],
        left: [-W * 0.12, H * 0.45],
        right: [W * 1.12, H * 0.45],
        'upper-left': [W * 0.12, -H * 0.1],
        'upper-right': [W * 0.88, -H * 0.1],
        center: [W * 0.5, H * 0.38],
      };
      const rawOrigin = item.from ?? item.source ?? item.at ?? item.center;
      const origin = Array.isArray(rawOrigin) && rawOrigin.length >= 2
        ? [Number(rawOrigin[0]), Number(rawOrigin[1])]
        : typeof rawOrigin === 'string' && dirPos[rawOrigin]
          ? dirPos[rawOrigin]
          : [W * 0.5, -H * 0.1];
      const rw = Math.max(16, W >> 1);
      const rh = Math.max(16, H >> 1);
      const lx = (origin[0] * rw) / W;
      const ly = (origin[1] * rh) / H;
      const diag = Math.hypot(rw, rh);
      const cone = item.spread !== undefined ? (Math.max(4, Number(item.spread)) * Math.PI) / 360 : Math.PI;
      const aim = item.angle !== undefined ? (Number(item.angle) * Math.PI) / 180 : Math.atan2(rh * 0.5 - ly, rw * 0.5 - lx);
      const n1 = noise2(seed * 19 + 11);

      let occData = null;
      let skyData = null;
      if (typeof item.occlude === 'string' && done.has(item.occlude)) {
        const oc = canvas(rw, rh);
        oc.getContext('2d').drawImage(done.get(item.occlude), 0, 0, rw, rh);
        occData = oc.getContext('2d').getImageData(0, 0, rw, rh).data;
      } else if (item.occlude === true || item.occlude === 'below' || item.occlude === 'sky') {
        const sc = canvas(rw, rh);
        sc.getContext('2d').drawImage(composite, 0, 0, rw, rh);
        skyData = sc.getContext('2d').getImageData(0, 0, rw, rh).data;
      } else if (typeof item.occlude === 'string' && item.occlude !== 'none') {
        notes.push(`No layer "${item.occlude}" to occlude rays; known: ${[...done.keys()].join(', ') || 'none'}.`);
      }

      const emit = canvas(rw, rh);
      const ex = emit.getContext('2d');
      const img = ex.createImageData(rw, rh);
      const d = img.data;
      const skyThresh = clamp(item.threshold ?? 0.62, 0.1, 0.98);
      const maxReach = diag * (0.58 + 0.58 * length);
      for (let y = 0; y < rh; y++) {
        for (let x = 0; x < rw; x++) {
          const i = (y * rw + x) * 4;
          const dx = x - lx;
          const dy = y - ly;
          const dist = Math.hypot(dx, dy);
          const ang = Math.atan2(dy, dx);
          const da = Math.abs(((ang - aim + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
          const inCone = cone >= Math.PI - 1e-3 ? 1 : 1 - smooth(cone * 0.72, cone, da);
          if (inCone <= 0.002) continue;
          const fall = Math.pow(1 - smooth(0, maxReach, dist), 1.35);
          if (fall <= 0.002) continue;
          const ca = Math.cos(ang), sa = Math.sin(ang);
          const s1 = fbm(n1, ca * 15 + 11.3, sa * 15 + 7.9, 1, 3);
          const s2 = fbm(n1, ca * 34 + 3.1, sa * 34 + 19.4, 1, 2);
          const rayNoise = streak > 0
            ? (1 - streak * 0.88) + streak * 0.88 * Math.pow(clamp(s1 * 0.65 + s2 * 0.35), 1.75)
            : 1;
          let open = 1;
          if (occData || skyData) {
            const stepsN = 16;
            const jit = ((x * 73 + y * 37) & 15) / 16;
            let vis = 1;
            let skyAcc = 0;
            for (let s = 0; s < stepsN; s++) {
              const u = (s + jit) / stepsN;
              const sx = Math.round(x + (lx - x) * u);
              const sy = Math.round(y + (ly - y) * u);
              if (sx < 0 || sx >= rw || sy < 0 || sy >= rh) {
                skyAcc += 1 / stepsN;
                continue;
              }
              const si = (sy * rw + sx) * 4;
              if (occData) {
                vis *= 1 - (occData[si + 3] / 255) * 0.22;
              } else if (skyData) {
                const lum = (0.2126 * skyData[si] + 0.7152 * skyData[si + 1] + 0.0722 * skyData[si + 2]) / 255;
                if (lum < skyThresh * 0.52) vis *= 0.86;
                else skyAcc += smooth(skyThresh - 0.14, Math.min(1, skyThresh + 0.16), lum) * vis / stepsN;
              }
            }
            open = occData ? vis : clamp(skyAcc * 2.1);
          }
          const a = clamp(inCone * fall * rayNoise * open);
          if (a <= 0.002) continue;
          d[i] = rgb[0];
          d[i + 1] = rgb[1];
          d[i + 2] = rgb[2];
          d[i + 3] = Math.round(a * 255);
        }
      }
      ex.putImageData(img, 0, 0);

      const soft = canvas(rw, rh);
      const sx = soft.getContext('2d');
      sx.filter = 'blur(4px)';
      sx.drawImage(emit, 0, 0);

      const cx = layer.getContext('2d');
      cx.save();
      if (Array.isArray(item.region) && item.region.length >= 3) {
        cx.beginPath();
        cx.moveTo(item.region[0][0], item.region[0][1]);
        for (let k = 1; k < item.region.length; k++) cx.lineTo(item.region[k][0], item.region[k][1]);
        cx.closePath();
        cx.clip();
      }
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'screen'] ?? 'screen';
      cx.globalAlpha = clamp(strength);
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(soft, 0, 0, W, H);
      cx.restore();
    }

    /**
     * Domain-warped turbulent billowing volumes (storm cumulus with torn lit rims and soft wet bellies in
     * `mode: "painterly"`, or graphic stepped cauliflower smoke/explosion lobes in `mode: "cel"`).
     */
    function billow(layer, rawItem) {
      const item = rawItem.billow && typeof rawItem.billow === 'object' ? { ...rawItem, ...rawItem.billow } : rawItem;
      const mode = item.mode === 'cel' || item.style === 'cel' ? 'cel' : 'painterly';
      const localSeed = Number(item.seed ?? seed) * 131 + 17;
      const rnd = rng(localSeed * 2654435761);
      const n1 = noise2(localSeed + 11);
      const n2 = noise2(localSeed + 37);
      const n3 = noise2(localSeed + 73);

      let puffs = [];
      const centerPt = Array.isArray(item.center) && item.center.length >= 2
        ? item.center
        : Array.isArray(item.at) && item.at.length >= 2
          ? item.at
          : Number.isFinite(Number(item.x)) && Number.isFinite(Number(item.y))
            ? [Number(item.x), Number(item.y)]
            : null;
      if (Array.isArray(item.puffs)) {
        for (const q of item.puffs) {
          if (Array.isArray(q) && q.length >= 3) puffs.push([Number(q[0]), Number(q[1]), Math.max(4, Number(q[2]))]);
          else if (q && typeof q === 'object') puffs.push([Number(q.x ?? 0), Number(q.y ?? 0), Math.max(4, Number(q.r ?? q.radius ?? 40))]);
        }
      } else if (centerPt) {
        const cx0 = Number(centerPt[0]), cy0 = Number(centerPt[1]);
        const rawR = item.radius ?? item.size;
        if (Array.isArray(rawR) && rawR.length >= 2) {
          const rx = Math.max(10, Number(rawR[0])), ry = Math.max(10, Number(rawR[1]));
          const count = Math.max(4, Math.min(9, Math.round((rx / Math.max(20, ry)) * 3.2)));
          for (let k = 0; k < count; k++) {
            const u = count > 1 ? (k / (count - 1)) * 2 - 1 : 0;
            const lobeR = Math.max(12, ry * (0.62 + 0.36 * (1 - u * u * 0.55)) * (0.85 + rnd() * 0.3));
            puffs.push([cx0 + u * (rx - lobeR * 0.55) + (rnd() - 0.5) * ry * 0.25, cy0 + (rnd() - 0.5) * ry * 0.32, lobeR]);
          }
        } else {
          const r = Math.max(8, Number(rawR ?? Math.min(W, H) * 0.22));
          if (mode === 'cel') {
            puffs.push([cx0, cy0, r * 0.84]);
            for (let k = 0; k < 4; k++) {
              const ang = (k / 4) * Math.PI * 2 - 0.55 + (rnd() - 0.5) * 0.45;
              const dist = r * (0.42 + rnd() * 0.22);
              puffs.push([cx0 + Math.cos(ang) * dist, cy0 + Math.sin(ang) * dist * 0.88, r * (0.48 + rnd() * 0.24)]);
            }
          } else {
            puffs.push([cx0, cy0, r]);
          }
        }
      } else if (Array.isArray(item.points) && item.points.length >= 2) {
        const baseR = Array.isArray(item.size) ? Number(item.size[0]) : Number(item.width ?? item.size ?? Math.min(W, H) * 0.12);
        const endR = Array.isArray(item.size) && item.size.length >= 2 ? Number(item.size[1]) : baseR;
        const pts = resample(item.points, Math.max(8, Math.min(baseR, endR) * 0.42), false, true);
        for (let i = 0; i < pts.length; i++) {
          const t = pts.length > 1 ? i / (pts.length - 1) : 0;
          const r = Math.max(6, (baseR + (endR - baseR) * t) * (0.78 + rnd() * 0.46) * (pts[i].p ?? 1));
          puffs.push([pts[i].x + (rnd() - 0.5) * r * 0.28, pts[i].y + (rnd() - 0.5) * r * 0.28, r]);
        }
      }

      const carvings = [];
      const rawCarve = item.carve ?? item.gap;
      if (Array.isArray(rawCarve)) {
        if (rawCarve.length >= 2 && Array.isArray(rawCarve[0]) && rawCarve[0].length === 2) {
          const cr = Math.max(10, Number(item.gapWidth ?? item.carveWidth ?? Math.min(W, H) * 0.14));
          const cpts = resample(rawCarve, Math.max(8, cr * 0.4), false, true);
          for (const q of cpts) carvings.push([q.x, q.y, cr * (0.82 + rnd() * 0.36)]);
        } else {
          for (const q of rawCarve) {
            if (Array.isArray(q) && q.length >= 3) carvings.push([Number(q[0]), Number(q[1]), Math.max(4, Number(q[2]))]);
            else if (q && typeof q === 'object') carvings.push([Number(q.x ?? 0), Number(q.y ?? 0), Math.max(4, Number(q.r ?? 60))]);
          }
        }
      } else if (rawCarve && typeof rawCarve === 'object' && Array.isArray(rawCarve.points)) {
        const cr = Math.max(10, Number(rawCarve.width ?? Math.min(W, H) * 0.14));
        const cpts = resample(rawCarve.points, Math.max(8, cr * 0.4), false, true);
        for (const q of cpts) carvings.push([q.x, q.y, cr * (0.82 + rnd() * 0.36)]);
      }

      if (!puffs.length && carvings.length && !Array.isArray(item.region)) {
        const colsN = 6, rowsN = 4;
        for (let ry = 0; ry < rowsN; ry++) {
          for (let rx = 0; rx < colsN; rx++) {
            const px = ((rx + 0.12 + rnd() * 0.76) / colsN) * W;
            const py = ((ry + 0.08 + rnd() * 0.82) / rowsN) * (H * 0.76);
            const pr = Math.min(W, H) * (0.17 + rnd() * 0.15);
            let insideRift = false;
            for (const cv of carvings) {
              if (Math.hypot(px - cv[0], py - cv[1]) < cv[2] * 0.85) { insideRift = true; break; }
            }
            if (!insideRift) puffs.push([px, py, pr]);
          }
        }
      }

      const isCloudFill = Boolean(item.cloudShape || item.fill === 'cloud' || (!puffs.length && Array.isArray(item.region) && item.region.length >= 3 && item.clip === undefined));
      const polyShape = !puffs.length && Array.isArray(item.region) && item.region.length >= 3 ? item.region : null;
      const wisps = clamp(Number(item.wisps ?? item.wisp ?? (mode === 'cel' ? 0 : 0.62)), 0, 1.25);
      const translucency = clamp(Number(item.translucency ?? (mode === 'cel' ? 0 : 0.56)), 0, 1.0);
      const windDir = dirOf(item.wind ?? item.sweep ?? 8, [0.99, 0.14]);

      let bx0 = 0, by0 = 0, bx1 = W, by1 = H;
      if (puffs.length) {
        bx0 = W; by0 = H; bx1 = 0; by1 = 0;
        for (const [px, py, pr] of puffs) {
          const pad = pr * (1.45 + wisps * 0.28) + 20;
          if (px - pad < bx0) bx0 = px - pad;
          if (py - pad < by0) by0 = py - pad;
          if (px + pad > bx1) bx1 = px + pad;
          if (py + pad > by1) by1 = py + pad;
        }
        bx0 = clamp(Math.floor(bx0), 0, W);
        by0 = clamp(Math.floor(by0), 0, H);
        bx1 = clamp(Math.ceil(bx1), 0, W);
        by1 = clamp(Math.ceil(by1), 0, H);
      } else if (polyShape) {
        const [rx0, ry0, rx1, ry1] = bounds(polyShape);
        const pad = isCloudFill ? Math.round(clamp(Math.min(rx1 - rx0, ry1 - ry0) * 0.32, 18, 64)) : 2;
        bx0 = clamp(Math.floor(rx0 - pad), 0, W);
        by0 = clamp(Math.floor(ry0 - pad), 0, H);
        bx1 = clamp(Math.ceil(rx1 + pad), 0, W);
        by1 = clamp(Math.ceil(ry1 + pad), 0, H);
      }
      const bw = bx1 - bx0, bh = by1 - by0;
      if (bw < 2 || bh < 2) return;

      const avgR = puffs.length
        ? puffs.reduce((s, q) => s + q[2], 0) / puffs.length
        : polyShape
          ? Math.max(22, Math.min(bw, bh) * 0.36)
          : Math.min(W, H) * 0.22;
      const baseSc = clamp(avgR * 0.74, 18, 165);
      const rawScale = Number(item.scale);
      const sc = Math.max(16, Number.isFinite(rawScale) && rawScale > 0 ? (rawScale <= 10 ? baseSc * rawScale : rawScale) : baseSc);
      const warp = clamp(Number(item.warp ?? 0.85), 0, 2.0);
      const turb = clamp(Number(item.turbulence ?? 0.50), 0.08, 1.4);
      const edgeCrisp = clamp(Number(item.edge ?? 0.76), 0, 1);
      const steps = Math.max(2, Math.min(8, Math.round(Number(item.steps ?? 4))));
      const baseDensity = Number(item.density ?? 0.58);

      const rawColorInput = item.colors ?? item.stops;
      const rawCols = Array.isArray(rawColorInput) && rawColorInput.length >= 2
        ? rawColorInput
        : rawColorInput && typeof rawColorInput === 'object'
          ? [rawColorInput.shadow ?? '#1b2438', rawColorInput.mid ?? '#465675', rawColorInput.lit ?? '#d7e4f2', rawColorInput.rim ?? '#ffffff']
          : item.color
            ? [mixRgb(parseColor(item.color), [14, 18, 28], 0.62), parseColor(item.color), mixRgb(parseColor(item.color), [250, 252, 255], 0.58), [255, 255, 255]]
            : [[26, 35, 56], [68, 84, 114], [212, 226, 240], [255, 255, 255]];
      const stops = rawCols.map((c, idx) => {
        let rgb;
        if (Array.isArray(c) && c.length === 2 && typeof c[0] === 'number') rgb = parseColor(c[1]);
        else if (c && typeof c === 'object' && !Array.isArray(c)) rgb = parseColor(c.color ?? '#465675');
        else rgb = Array.isArray(c) && c.length >= 3 ? c.map(Number) : parseColor(c);
        // Prevent dead `#000` black holes and neon royal-blue fringes (`#0828a8`) in painterly clouds unless `crushBlack` is set
        if (mode !== 'cel' && !item.crushBlack && idx < rawCols.length - 1) {
          const [h, s, l] = rgbToHsl(clamp(rgb[0], 0, 255), clamp(rgb[1], 0, 255), clamp(rgb[2], 0, 255));
          const minL = idx === 0 ? 0.11 : 0.20;
          const maxS = l < 0.30 ? 0.36 : l < 0.50 ? 0.46 : 0.72;
          if (l < minL || s > maxS) rgb = hslToRgb(h, Math.min(s, maxS), Math.max(l, minL));
        }
        return rgb;
      });
      const sampleRamp = (t) => {
        const u = clamp(t) * (stops.length - 1);
        const idx = Math.min(stops.length - 2, Math.floor(u));
        const f = u - idx;
        return [
          stops[idx][0] + (stops[idx + 1][0] - stops[idx][0]) * f,
          stops[idx][1] + (stops[idx + 1][1] - stops[idx][1]) * f,
          stops[idx][2] + (stops[idx + 1][2] - stops[idx][2]) * f,
        ];
      };

      const pointLight = Array.isArray(item.light) && item.light.length >= 2 ? [Number(item.light[0]), Number(item.light[1])] : null;
      const dirLight = !pointLight ? dirOf(item.light ?? -60, [-0.5, -0.866]) : null;

      const step = 2;
      const gw = Math.ceil(bw / step) + 3;
      const gh = Math.ceil(bh / step) + 3;
      // Optional soft SDF field from custom polygon/path silhouette so `s.cloud(poly, ...)` billows naturally!
      let polySoft = null;
      if (polyShape && isCloudFill) {
        const rawMask = new Float32Array(gw * gh);
        for (let gy = 0; gy < gh; gy++) {
          const py = by0 + (gy - 1) * step;
          for (let gx = 0; gx < gw; gx++) {
            const px = bx0 + (gx - 1) * step;
            rawMask[gy * gw + gx] = inside(polyShape, px, py) ? 1 : 0;
          }
        }
        const softR = clamp(Math.round(Math.min(gw, gh) * 0.28), 6, 38);
        polySoft = blurAlpha(rawMask, gw, gh, softR, false);
      }
      const pCx = (bx0 + bx1) * 0.5, pCy = (by0 + by1) * 0.5;
      const pRx = Math.max(24, bw * 0.5), pRy = Math.max(24, bh * 0.5);
      const rawD = new Float32Array(gw * gh);
      const baseArr = new Float32Array(gw * gh);
      const crestF = new Float32Array(gw * gh);
      for (let gy = 0; gy < gh; gy++) {
        const py = by0 + (gy - 1) * step;
        for (let gx = 0; gx < gw; gx++) {
          const px = bx0 + (gx - 1) * step;
          const gi = gy * gw + gx;
          const qx = fbm(n1, px / sc, py / sc, 1, 2) - 0.5;
          const qy = fbm(n2, px / sc + 3.7, py / sc + 8.1, 1, 2) - 0.5;
          const wv = fbm(n3, px / sc + warp * 1.60 * qx, py / sc + warp * 1.60 * qy, 1, 2);
          const subLobe = fbm(n1, px / (sc * 0.72) + 4.3, py / (sc * 0.72) - 2.7, 1, 2) - 0.5;
          let base = baseDensity;
          if (puffs.length) {
            base = -1.5;
            for (let k = 0; k < puffs.length; k++) {
              const dx = (px - puffs[k][0]) * (isCloudFill ? 0.84 : 0.92);
              const rawDy = py - puffs[k][1];
              // Cumulus domes stay billowy on top while undersides flatten & dissolve softly into vapor (never round caterpillar balls!)
              const dy = isCloudFill && rawDy > 0 ? rawDy * 1.24 : rawDy;
              const u = Math.hypot(dx, dy) / puffs[k][2];
              const v = u < 1.35 ? 1 - u * u * 0.78 : 1 - u;
              if (k === 0) base = v;
              else {
                const mergeSpan = isCloudFill ? 0.62 : 0.42;
                const hk = Math.max(0, mergeSpan - Math.abs(base - v)) / mergeSpan;
                base = Math.max(base, v) + hk * hk * (isCloudFill ? 0.20 : 0.12);
              }
            }
            base *= 1.08;
          } else if (polySoft) {
            const dome = 1 - 0.26 * Math.min(1.4, Math.hypot((px - pCx) / pRx, (py - pCy) / pRy));
            base = (polySoft[gi] * (0.78 + 0.22 * dome) - 0.38) * 1.85;
          }
          // Dampen FBM turbulence inside the deep cloud belly so cloud interiors stay creamy & soft (never wormy/speckled ice-rock)!
          const edgeZone = mode === 'cel' ? 1.0 : (1 - 0.76 * smooth(0.18, 0.72, base));
          let d = base + ((wv - 0.48) * turb + subLobe * turb * 0.14) * edgeZone;
          if (carvings.length) {
            let cut = 0;
            const cwx = px + qx * sc * 1.42 + (wv - 0.5) * sc * 0.65;
            const cwy = py + qy * sc * 1.42 - (wv - 0.5) * sc * 0.60;
            for (let k = 0; k < carvings.length; k++) {
              const cdx = cwx - carvings[k][0], cdy = cwy - carvings[k][1];
              const ang = Math.atan2(cdy, cdx);
              const lobeR = carvings[k][2] * (1 + 0.22 * Math.sin(ang * 3 + k * 1.7) + 0.14 * Math.cos(ang * 5 - k * 2.3));
              const u = Math.hypot(cdx, cdy) / Math.max(12, lobeR);
              const v = 1.12 - u * u * 0.92 + subLobe * 0.22;
              if (v > cut) cut = v;
            }
            if (cut > 0) d -= cut * 1.18;
          }
          rawD[gi] = d;
          baseArr[gi] = base;
          crestF[gi] = clamp((wv - 0.25) * 1.15 + subLobe * 0.55);
        }
      }
      // Smooth coarse density once so cumulus silhouettes form broad creamy arcs without speckled islands.
      const D = new Float32Array(gw * gh);
      for (let gy = 0; gy < gh; gy++) {
        const y0 = Math.max(0, gy - 1), y1 = Math.min(gh - 1, gy + 1);
        for (let gx = 0; gx < gw; gx++) {
          const x0 = Math.max(0, gx - 1), x1 = Math.min(gw - 1, gx + 1);
          D[gy * gw + gx] =
            (rawD[gy * gw + gx] * 4 +
              (rawD[gy * gw + x0] + rawD[gy * gw + x1] + rawD[y0 * gw + gx] + rawD[y1 * gw + gx]) * 2 +
              rawD[y0 * gw + x0] + rawD[y0 * gw + x1] + rawD[y1 * gw + x0] + rawD[y1 * gw + x1]) / 16;
        }
      }

      const bilerp = (arr, fx, fy) => {
        const ix = clamp(Math.floor(fx), 0, gw - 2);
        const iy = clamp(Math.floor(fy), 0, gh - 2);
        const tx = fx - ix, ty = fy - iy;
        const r0 = iy * gw + ix, r1 = r0 + gw;
        return (arr[r0] * (1 - tx) + arr[r0 + 1] * tx) * (1 - ty) + (arr[r1] * (1 - tx) + arr[r1 + 1] * tx) * ty;
      };
      const IL = new Float32Array(gw * gh);
      const RM = new Float32Array(gw * gh);
      const PL = new Float32Array(gw * gh);
      const normScale = sc * 0.28;
      const maxLightReach = Math.max(180, Math.hypot(bw, bh) * 0.36);
      for (let gy = 1; gy < gh - 1; gy++) {
        const py = by0 + (gy - 1) * step;
        for (let gx = 1; gx < gw - 1; gx++) {
          const px = bx0 + (gx - 1) * step;
          const idx = gy * gw + gx;
          const d = D[idx];
          const nxRaw = -(D[idx + 1] - D[idx - 1]) * 0.5 * (normScale / step);
          const nyRaw = -(D[idx + gw] - D[idx - gw]) * 0.5 * (normScale / step);
          const nzRaw = 1.0;
          const inv = 1 / Math.hypot(nxRaw, nyRaw, nzRaw);
          let ux, uy, lightDistFade = 1.0;
          if (pointLight) {
            const dx = pointLight[0] - px, dy = pointLight[1] - py;
            const dl = Math.max(1, Math.hypot(dx, dy));
            ux = dx / dl; uy = dy / dl;
            lightDistFade = smooth(maxLightReach, maxLightReach * 0.18, dl);
          } else {
            ux = dirLight[0]; uy = dirLight[1];
          }
          const gradLen = Math.hypot(nxRaw, nyRaw);
          // Smoothly weight 2D outward normal by gradient magnitude so flat cloud bellies NEVER suffer a binary threshold jump!
          const gWeight = smooth(0.012, 0.16, gradLen);
          const planarDot = gWeight * ((nxRaw * ux + nyRaw * uy) / Math.max(1e-4, gradLen)) - (1 - gWeight) * 0.06;
          // Smooth bilinear 3-step self-occlusion toward the sun so sunward billows softly shade leeward valleys
          let occ = 0;
          for (const [dist, wOcc] of [[sc * 0.22, 0.45], [sc * 0.48, 0.33], [sc * 0.82, 0.22]]) {
            const hSun = bilerp(D, gx + (ux * dist) / step, gy + (uy * dist) / step);
            occ += smooth(0.02, 0.55, hSun - d) * wOcc;
          }
          const selfShade = clamp(1 - occ * 0.34, 0.56, 1);
          const ndotl = clamp(((nxRaw * ux + nyRaw * uy) * inv * 0.78 + 0.38) * selfShade * (0.35 + 0.65 * lightDistFade));
          // Break carved rift rims across sculpted cumulus crests so silver light pools on puff tops and fades cleanly in troughs
          const crestMod = carvings.length ? smooth(0.28, 0.74, crestF[idx]) : (0.48 + 0.52 * smooth(0.16, 0.76, crestF[idx]));
          const rim = smooth(-0.10, 0.0, d) * smooth(0.28, 0.01, d) * smooth(0.10, 0.74, planarDot) * crestMod * lightDistFade;
          IL[idx] = ndotl;
          RM[idx] = rim;
          PL[idx] = planarDot;
        }
      }

      const sub = canvas(bw, bh);
      const sx = sub.getContext('2d');
      const img = sx.createImageData(bw, bh);
      const outD = img.data;
      const opac = clamp(item.opacity ?? 1);

      for (let y = 0; y < bh; y++) {
        const fy = y / step + 1;
        const py = by0 + y;
        for (let x = 0; x < bw; x++) {
          const fx = x / step + 1;
          const d = bilerp(D, fx, fy);
          if (d < -0.44) continue;
          const il = bilerp(IL, fx, fy);
          const rm = bilerp(RM, fx, fy);
          const pl = bilerp(PL, fx, fy);
          let a, tone;
          if (mode === 'cel') {
            a = smooth(-0.022, 0.022, d);
            if (a <= 0.003) continue;
            // Graphic inner pinch-crevice accent where overlapping lobes meet (`d` moderate, gradient flat)
            const d0 = d;
            const dx1 = bilerp(D, Math.min(gw - 1, fx + 1), fy) - bilerp(D, Math.max(0, fx - 1), fy);
            const dy1 = bilerp(D, fx, Math.min(gh - 1, fy + 1)) - bilerp(D, fx, Math.max(0, fy - 1));
            const gradMag = Math.hypot(dx1, dy1);
            const crevice = d0 > 0.12 && d0 < 0.68 && gradMag < 0.13 ? (1 - gradMag / 0.13) * 0.44 : 0;
            const rawT = clamp(il * 0.72 + rm * 0.64 - smooth(0.38, 0.98, d) * 0.14 - crevice);
            const q = Math.floor(rawT * steps) / Math.max(1, steps - 1);
            tone = clamp(q);
          } else {
            const pxW = bx0 + x;
            // 1. Crisp sunlit cumulus crests (`受光处边缘利落`: planarDot > 0.14) vs wispy wind-frayed trailing edges (`其余边缘带絮丝`)
            const litFacing = smooth(0.10, 0.68, pl) * edgeCrisp;
            let dEff = d;
            // Restrict fibrous wisps strictly to the cloud margin (`-0.16 < d < 0.34`) so empty sky (`d < -0.18`) never spawns detached islands!
            const wispZone = wisps * (1 - litFacing) * smooth(-0.16, -0.01, d) * smooth(0.34, 0.04, d);
            if (wispZone > 0.01) {
              const wu = pxW * windDir[0] + py * windDir[1];
              const wv2 = -pxW * windDir[1] + py * windDir[0];
              const warpShift = (fbm(n2, pxW / (sc * 0.9), py / (sc * 0.9), 1, 2) - 0.5) * sc * 0.22;
              const streak1 = fbm(n1, wu / (sc * 1.35), (wv2 + warpShift) / Math.max(5.5, sc * 0.095), 1, 3);
              const streak2 = fbm(n3, wu / (sc * 0.58) + 7.1, (wv2 - warpShift * 0.6) / Math.max(3.2, sc * 0.048), 1, 2);
              const filament = (streak1 * 0.68 + streak2 * 0.32 - 0.50) * 0.46 * wispZone;
              dEff += filament;
            }
            const softW = 0.055 + 0.44 * (1 - litFacing);
            a = smooth(-softW * 0.55, softW * 0.48, dEff);
            if (a <= 0.003) continue;

            // 2. Soft creamy cloud body (`云体柔和`): gentle vertical dome + smooth planar light without dark worm holes
            const vNorm = clamp((py - by0) / Math.max(24, bh));
            const domeLift = (1 - vNorm) * 0.22;
            const shadowClamp = smooth(-0.38, 0.42, pl);
            const calmIl = il * 0.72 + shadowClamp * 0.28;
            // Subtle broad gouache wash stroke (low amplitude so it never creates dark blotches)
            const bu = pxW * windDir[0] + py * windDir[1];
            const bv = -pxW * windDir[1] + py * windDir[0];
            const softWash = (fbm(n2, bu / (sc * 1.25), bv / (sc * 0.48), 1, 2) - 0.5) * 0.055;

            // 3. Subsurface thin-vapor translucency (`柔软透光` / `透過光`): thin edges toward light glow luminously & let sky breathe through
            const thinness = smooth(0.42, 0.0, Math.max(0, dEff));
            const ptReach = pointLight ? smooth(maxLightReach, maxLightReach * 0.16, Math.hypot(pointLight[0] - pxW, pointLight[1] - py)) : 1.0;
            const lightReach = smooth(-0.28, 0.58, pl) * ptReach;
            const transGlow = thinness * lightReach * translucency;
            a *= (1 - transGlow * 0.24);

            tone = clamp(
              0.16
              + (calmIl * 0.54 + domeLift + softWash) * (0.52 + 0.48 * shadowClamp)
              + rm * 0.76
              + transGlow * 0.38
            );
          }
          const rgb = sampleRamp(tone);
          const o = (y * bw + x) * 4;
          outD[o] = rgb[0];
          outD[o + 1] = rgb[1];
          outD[o + 2] = rgb[2];
          outD[o + 3] = Math.round(clamp(a * opac) * 255);
        }
      }
      sx.putImageData(img, 0, 0);
      const bristleAmt = mode === 'painterly' && item.bristles !== false ? clamp(Number(item.bristles ?? 0.44), 0, 1) : 0;
      if (bristleAmt > 0.02 && avgR >= 24 && !(tile)) {
        const bCount = clamp(Math.round(((bw * bh) / 165) * bristleAmt), 16, 780);
        const windAng = Math.atan2(windDir[1], windDir[0]);
        sx.save();
        sx.lineCap = 'round';
        for (let bi = 0; bi < bCount; bi++) {
          const lx = 2 + rnd() * (bw - 4), ly = 2 + rnd() * (bh - 4);
          const o = ((ly | 0) * bw + (lx | 0)) * 4;
          const pa = outD[o + 3] / 255;
          if (pa < 0.24) continue;
          const fx = lx / step + 1, fy = ly / step + 1;
          const gx1 = bilerp(D, Math.min(gw - 1, fx + 1), fy) - bilerp(D, Math.max(0, fx - 1), fy);
          const gy1 = bilerp(D, fx, Math.min(gh - 1, fy + 1)) - bilerp(D, fx, Math.max(0, fy - 1));
          const gMag = Math.hypot(gx1, gy1);
          const ang = (gMag > 0.045 ? Math.atan2(gy1, gx1) + Math.PI * 0.5 : windAng) + (rnd() - 0.5) * 0.32;
          const len = clamp(avgR * (0.15 + rnd() * 0.16), 6, 24), wid = clamp(len * 0.24, 1.4, 5.2);
          const ca = Math.cos(ang), sa = Math.sin(ang), nx = -sa, ny = ca;
          const shift = (rnd() - 0.5) * 11;
          sx.strokeStyle = rgbCss([clamp(outD[o] + shift * 1.1, 0, 255), clamp(outD[o + 1] + shift * 0.9, 0, 255), clamp(outD[o + 2] + shift * 0.7, 0, 255)], clamp(pa * bristleAmt * 0.34, 0.04, 0.42));
          for (let f = 0; f < 3; f++) {
            const off = ((f - 1) + (rnd() - 0.5) * 0.4) * wid * 0.42;
            const hl = len * (0.42 + rnd() * 0.16), bow = (rnd() - 0.5) * wid * 0.45;
            sx.lineWidth = Math.max(0.7, (wid / 3) * (0.75 + rnd() * 0.5));
            sx.beginPath();
            sx.moveTo(lx - ca * hl + nx * off, ly - sa * hl + ny * off);
            sx.quadraticCurveTo(lx + nx * (off + bow), ly + ny * (off + bow), lx + ca * hl + nx * off, ly + sa * hl + ny * off);
            sx.stroke();
          }
        }
        sx.restore();
      }

      const cx = layer.getContext('2d');
      cx.save();
      if (Array.isArray(item.region) && item.region.length >= 3 && item.clip === true) {
        cx.beginPath();
        cx.moveTo(item.region[0][0], item.region[0][1]);
        for (let k = 1; k < item.region.length; k++) cx.lineTo(item.region[k][0], item.region[k][1]);
        cx.closePath();
        cx.clip();
      }
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'normal'] ?? 'source-over';
      cx.drawImage(sub, bx0, by0);
      cx.restore();
    }

    /** Palette-knife / painterly wet-edge stroke: razor-crisp on `hardSide`, feathered and pigment-mixing on the belly. */
    function knife(layer, item) {
      const ptsRaw = item.points ?? (typeof item.path === 'string' ? polyOf(item.path) : null);
      if (!Array.isArray(ptsRaw) || ptsRaw.length < 2) return;
      const w0 = Array.isArray(item.size) ? Number(item.size[0]) : Number(item.width ?? item.size ?? 24);
      const w1 = Array.isArray(item.size) && item.size.length >= 2 ? Number(item.size[1]) : w0;
      const wet = clamp(Number(item.wet ?? 0.32), 0, 0.95);
      const hardSide = Number(item.hardSide ?? 1) >= 0 ? 1 : -1;
      const rough = clamp(Number(item.rough ?? 0.32), 0, 1);
      const opac = clamp(Number(item.opacity ?? 0.92), 0, 1);
      let curRgb = parseColor(item.color ?? '#dce4ee').slice();
      const step = Math.max(1.5, Math.min(w0, w1) * 0.16);
      const samples = resample(ptsRaw, step, !!ptsRaw.closed, item.curve !== false);
      if (!samples.length) return;

      const box = boxOf(samples, Math.max(w0, w1) + 8);
      if (box.w < 1 || box.h < 1) return;
      const cx = layer.getContext('2d');
      const img = cx.getImageData(box.x, box.y, box.w, box.h);
      const d = img.data;
      const nTooth = noise2(seed * 71 + 9);

      for (let i = 0; i < samples.length; i++) {
        const t = samples.length > 1 ? i / (samples.length - 1) : 0;
        const s = samples[i];
        const halfW = Math.max(1, (w0 + (w1 - w0) * t) * (s.p ?? 0.85) * 0.5);
        const halfL = Math.max(1.2, step * 0.9);
        const ca = Math.cos(s.angle), sa = Math.sin(s.angle);
        const nx = -sa, ny = ca;
        const sx0 = Math.round(s.x - box.x), sy0 = Math.round(s.y - box.y);
        if (wet > 0 && sx0 >= 0 && sx0 < box.w && sy0 >= 0 && sy0 < box.h) {
          const pi = (sy0 * box.w + sx0) * 4;
          if (d[pi + 3] > 24) {
            const k = wet * 0.14;
            curRgb[0] += (d[pi] - curRgb[0]) * k;
            curRgb[1] += (d[pi + 1] - curRgb[1]) * k;
            curRgb[2] += (d[pi + 2] - curRgb[2]) * k;
          }
        }
        const rPad = Math.ceil(Math.max(halfW, halfL)) + 2;
        const x0 = Math.max(0, Math.floor(s.x - box.x - rPad));
        const x1 = Math.min(box.w - 1, Math.ceil(s.x - box.x + rPad));
        const y0 = Math.max(0, Math.floor(s.y - box.y - rPad));
        const y1 = Math.min(box.h - 1, Math.ceil(s.y - box.y + rPad));
        for (let py = y0; py <= y1; py++) {
          const dy = py + box.y - s.y;
          for (let px = x0; px <= x1; px++) {
            const dx = px + box.x - s.x;
            const u = (dx * ca + dy * sa) / halfL;
            if (Math.abs(u) > 1) continue;
            const v = (dx * nx + dy * ny) / halfW;
            if (Math.abs(v) > 1.05) continue;
            const sv = v * hardSide;
            const tooth = (nTooth((px + box.x) * 0.25, (py + box.y) * 0.25) - 0.5) * rough;
            let crossA;
            if (sv >= 0) crossA = smooth(1.0 + tooth * 0.25, 0.86 + tooth * 0.2, sv);
            else crossA = Math.pow(clamp(1 + sv + tooth * 0.55), 1.85);
            const alongA = 1 - u * u * 0.45;
            const a = clamp(crossA * alongA * opac * 0.55);
            if (a <= 0.004) continue;
            const oi = (py * box.w + px) * 4;
            const dstA = d[oi + 3] / 255;
            const outA = a + dstA * (1 - a);
            if (outA <= 0) continue;
            d[oi] = (curRgb[0] * a + d[oi] * dstA * (1 - a)) / outA;
            d[oi + 1] = (curRgb[1] * a + d[oi + 1] * dstA * (1 - a)) / outA;
            d[oi + 2] = (curRgb[2] * a + d[oi + 2] * dstA * (1 - a)) / outA;
            d[oi + 3] = Math.round(outA * 255);
          }
        }
      }
      cx.putImageData(img, box.x, box.y);
    }

    /** Directional wet smudge dragging existing pigment along a stroke path to soften selected edges. */
    function smudge(layer, rawItem) {
      const item = rawItem.smudge && typeof rawItem.smudge === 'object' ? { ...rawItem, ...rawItem.smudge } : rawItem;
      const ptsRaw = item.points ?? (typeof item.path === 'string' ? polyOf(item.path) : null);
      if (!Array.isArray(ptsRaw) || ptsRaw.length < 2) return;
      const rad = Math.max(2, Number(item.width ?? item.size ?? 22) * 0.5);
      const strength = clamp(Number(item.strength ?? 0.65), 0.05, 0.96);
      const step = Math.max(1.2, rad * 0.28);
      const samples = resample(ptsRaw, step, false, item.curve !== false);
      if (samples.length < 2) return;
      const box = boxOf(samples, rad + 4);
      if (box.w < 2 || box.h < 2) return;
      const cx = layer.getContext('2d');
      const img = cx.getImageData(box.x, box.y, box.w, box.h);
      const d = img.data;
      const R = Math.ceil(rad);
      const side = R * 2 + 1;
      const carry = new Float32Array(side * side * 4);
      let primed = false;
      for (const s of samples) {
        const sx = Math.round(s.x - box.x), sy = Math.round(s.y - box.y);
        for (let dy = -R; dy <= R; dy++) {
          const py = sy + dy;
          if (py < 0 || py >= box.h) continue;
          for (let dx = -R; dx <= R; dx++) {
            const px = sx + dx;
            if (px < 0 || px >= box.w) continue;
            const dist = Math.hypot(dx, dy) / rad;
            if (dist >= 1) continue;
            const fall = (1 - dist * dist) * strength * (s.p ?? 0.85);
            const ci = ((dy + R) * side + (dx + R)) * 4;
            const pi = (py * box.w + px) * 4;
            if (!primed) {
              carry[ci] = d[pi]; carry[ci + 1] = d[pi + 1]; carry[ci + 2] = d[pi + 2]; carry[ci + 3] = d[pi + 3];
            } else {
              const pickup = 1 - strength * 0.82;
              carry[ci] += (d[pi] - carry[ci]) * pickup;
              carry[ci + 1] += (d[pi + 1] - carry[ci + 1]) * pickup;
              carry[ci + 2] += (d[pi + 2] - carry[ci + 2]) * pickup;
              carry[ci + 3] += (d[pi + 3] - carry[ci + 3]) * pickup;
              d[pi] += (carry[ci] - d[pi]) * fall;
              d[pi + 1] += (carry[ci + 1] - d[pi + 1]) * fall;
              d[pi + 2] += (carry[ci + 2] - d[pi + 2]) * fall;
              d[pi + 3] += (carry[ci + 3] - d[pi + 3]) * fall;
            }
          }
        }
        primed = true;
      }
      cx.putImageData(img, box.x, box.y);
    }

    /** Undulating FBM atmospheric mist / ground fog bank eating into object bases for multi-plane depth. */
    function mist(layer, rawItem) {
      const item = rawItem.mist && typeof rawItem.mist === 'object' ? { ...rawItem, ...rawItem.mist } : rawItem;
      const y0 = Number(item.y0 ?? item.y ?? item.top ?? H * 0.52);
      const y1 = Number(item.y1 ?? (item.height !== undefined ? y0 + Number(item.height) : H));
      const rgb = parseColor(item.color ?? '#dfe7f0');
      const strength = clamp(Number(item.strength ?? item.opacity ?? 0.78), 0, 1);
      const rough = clamp(Number(item.turbulence ?? item.rough ?? 0.36), 0, 1.2);
      const sc = Math.max(16, Number(item.scale ?? W * 0.16));
      const n = noise2(Number(item.seed ?? seed) * 53 + 19);
      const span = Math.abs(y1 - y0) || 1;
      const dir = y1 >= y0 ? 1 : -1;
      const sub = canvas(W, H);
      const sx = sub.getContext('2d');
      const img = sx.createImageData(W, H);
      const d = img.data;
      const minY = clamp(Math.floor(Math.min(y0, y1) - span * rough - 12), 0, H);
      const maxY = clamp(Math.ceil(Math.max(y0, y1) + span * rough + 12), 0, H);
      const endsInside = (dir > 0 ? y1 < H - 4 : y1 > 4) && item.fadeEnd !== false;
      for (let y = minY; y < maxY; y++) {
        for (let x = 0; x < W; x++) {
          const w = (fbm(n, x / sc, y / (sc * 0.55), 1, 3) - 0.48) * rough;
          const uRaw = ((y - y0) * dir) / span;
          const t = uRaw + w;
          if (t <= 0) continue;
          const endFade = endsInside ? 1 - smooth(0.72, 1.08, uRaw + w * 0.55) : 1;
          const a = smooth(0, 1, t) * endFade * strength;
          if (a <= 0.003) continue;
          const i = (y * W + x) * 4;
          d[i] = rgb[0]; d[i + 1] = rgb[1]; d[i + 2] = rgb[2]; d[i + 3] = Math.round(a * 255);
        }
      }
      sx.putImageData(img, 0, 0);
      const cx = layer.getContext('2d');
      cx.save();
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'normal'] ?? 'source-over';
      cx.drawImage(sub, 0, 0);
      cx.restore();
    }

    /** Volumetric searchlight / lantern spill / window shaft cone with Gaussian falloff, air streaks, and zero box clipping. */
    function beam(layer, rawItem) {
      const item = rawItem.beam && typeof rawItem.beam === 'object' ? { ...rawItem, ...rawItem.beam } : rawItem;
      const from = Array.isArray(item.from ?? item.source ?? item.origin) ? (item.from ?? item.source ?? item.origin).map(Number) : [W * 0.25, H * 0.22];
      let to = Array.isArray(item.to ?? item.target) ? (item.to ?? item.target).map(Number) : null;
      if (!to && item.angle !== undefined) {
        const angRad = Math.abs(Number(item.angle)) > Math.PI * 2 ? (Number(item.angle) * Math.PI) / 180 : Number(item.angle);
        const reachLen = Number(item.length ?? item.dist ?? Math.hypot(W, H) * 0.72);
        to = [from[0] + Math.cos(angRad) * reachLen, from[1] + Math.sin(angRad) * reachLen];
      }
      if (!to) to = [W * 0.78, H * 0.58];
      const vecLen = Math.max(8, Math.hypot(to[0] - from[0], to[1] - from[1]));
      const w0 = Math.max(1.5, Number(item.width0 ?? item.startWidth ?? 10));
      const spreadDefault = item.spread !== undefined ? w0 + 2 * vecLen * Math.tan((Math.abs(Number(item.spread)) > Math.PI ? (Number(item.spread) * Math.PI) / 180 : Number(item.spread)) * 0.5) : null;
      const w1 = Math.max(4, Number(item.width1 ?? item.endWidth ?? item.width ?? spreadDefault ?? 135));
      const rgb = parseColor(item.color ?? '#fff4d6');
      const strength = clamp(Number(item.strength ?? item.opacity ?? 0.58), 0, 1.6);
      if (strength <= 0.002) return;
      const vx = to[0] - from[0], vy = to[1] - from[1];
      const len = Math.max(8, Math.hypot(vx, vy));
      const ux = vx / len, uy = vy / len;
      const nx = -uy, ny = ux;
      const reach = len * 1.18;
      const lampR = Math.max(28, w0 * 3.4);
      const maxHalf = Math.max(w0, w1, lampR) * 1.35 + 28;
      const x0 = clamp(Math.floor(Math.min(from[0], from[0] + ux * reach) - maxHalf), 0, W);
      const x1 = clamp(Math.ceil(Math.max(from[0], from[0] + ux * reach) + maxHalf), 0, W);
      const y0 = clamp(Math.floor(Math.min(from[1], from[1] + uy * reach) - maxHalf), 0, H);
      const y1 = clamp(Math.ceil(Math.max(from[1], from[1] + uy * reach) + maxHalf), 0, H);
      if (x1 <= x0 || y1 <= y0) return;

      const nAir = noise2(Number(item.seed ?? seed) * 61 + 23);
      const sub = canvas(x1 - x0, y1 - y0);
      const sx = sub.getContext('2d');
      const img = sx.createImageData(x1 - x0, y1 - y0);
      const d = img.data;
      const bw = x1 - x0;
      for (let py = y0; py < y1; py++) {
        const dy = py - from[1];
        for (let px = x0; px < x1; px++) {
          const dx = px - from[0];
          const along = dx * ux + dy * uy;
          if (along < -lampR || along > reach) continue;
          const u = along / len;
          const cross = dx * nx + dy * ny;
          const halfW = Math.max(1.5, (w0 + (w1 - w0) * clamp(u, 0, 1.2)) * 0.5);
          const v = cross / halfW;
          const distFromOrigin = Math.hypot(dx, dy);
          if (Math.abs(v) > 2.35 && distFromOrigin > lampR) continue;
          const gauss = along > -w0 ? Math.exp(-v * v * 2.15) : 0;
          const startFade = smooth(-w0 * 0.45, w0 * 0.65, along);
          const endFade = 1 - smooth(0.68, 1.18, u);
          const invFall = 1 / (1 + Math.max(0, u) * 1.25);
          const streak = 0.78 + 0.34 * fbm(nAir, along / Math.max(28, len * 0.18), v * 3.2 + 7.4, 1, 2);
          const lampWindow = 1 - smooth(lampR * 0.45, lampR, distFromOrigin);
          const lampHot = Math.exp(-(distFromOrigin * distFromOrigin) / Math.max(16, w0 * w0 * 1.4)) * lampWindow * 0.58;
          const a = clamp((gauss * startFade * endFade * invFall * streak + lampHot) * strength);
          if (a <= 0.002) continue;
          const oi = ((py - y0) * bw + (px - x0)) * 4;
          const coreWhiten = clamp(lampHot * 0.8 + gauss * invFall * 0.25);
          d[oi] = Math.round(rgb[0] + (255 - rgb[0]) * coreWhiten);
          d[oi + 1] = Math.round(rgb[1] + (255 - rgb[1]) * coreWhiten);
          d[oi + 2] = Math.round(rgb[2] + (255 - rgb[2]) * coreWhiten);
          d[oi + 3] = Math.round(a * 255);
        }
      }
      sx.putImageData(img, 0, 0);
      if (item.dust !== false) {
        const drnd = rng((Number(item.seed ?? seed) * 911 + 17) >>> 0);
        const moteCount = Math.min(48, Math.max(8, Math.round(len * 0.06)));
        for (let m = 0; m < moteCount; m++) {
          const mu = 0.05 + drnd() * 0.88;
          const mv = (drnd() - 0.5) * 1.3;
          const hw = (w0 + (w1 - w0) * mu) * 0.5;
          const mx = from[0] + ux * mu * len + nx * mv * hw - x0;
          const my = from[1] + uy * mu * len + ny * mv * hw - y0;
          const mr = 0.7 + drnd() * 1.6;
          const ma = Math.exp(-mv * mv * 2.2) * (1 - mu * 0.65) * strength * 0.55;
          sx.fillStyle = rgbCss([255, 252, 244], ma);
          sx.beginPath();
          sx.arc(mx, my, mr, 0, Math.PI * 2);
          sx.fill();
        }
      }
      const cx = layer.getContext('2d');
      cx.save();
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'screen'] ?? 'screen';
      cx.drawImage(sub, x0, y0);
      cx.restore();
    }

    /** Screen-space planar water reflection with perspective ripple distortion, Fresnel tint, and specular shimmer streaks. */
    function water(layer, rawItem, composite) {
      const item = rawItem.water && typeof rawItem.water === 'object' ? { ...rawItem, ...rawItem.water } : rawItem;
      const poly = Array.isArray(item.region) ? item.region : Array.isArray(item.points) ? item.points : shapePolygon(item);
      let maskData = null;
      let minMaskY = H, maxMaskY = 0;
      if (Array.isArray(poly) && poly.length >= 3) {
        const mc = canvas(W, H);
        const mx = mc.getContext('2d');
        mx.fillStyle = '#fff';
        mx.beginPath();
        poly.forEach((p, i) => {
          if (p[1] < minMaskY) minMaskY = p[1];
          if (p[1] > maxMaskY) maxMaskY = p[1];
          if (i) mx.lineTo(p[0], p[1]); else mx.moveTo(p[0], p[1]);
        });
        mx.closePath();
        mx.fill();
        maskData = mx.getImageData(0, 0, W, H).data;
      }
      const y0 = clamp(Number(item.y ?? item.y0 ?? item.horizon ?? (maskData ? minMaskY : H * 0.62)), 1, H - 2);
      const yEnd = maskData ? clamp(Math.ceil(maxMaskY), y0 + 1, H) : H;
      const snapC = canvas(W, H);
      const snx = snapC.getContext('2d');
      if (composite) snx.drawImage(composite, 0, 0);
      snx.drawImage(layer, 0, 0);
      const src = snx.getImageData(0, 0, W, H).data;

      const deepRgb = parseColor(item.color ?? '#131e30');
      const skyTint = parseColor(item.tint ?? item.sky ?? '#324766');
      const reflStr = clamp(Number(item.strength ?? item.reflect ?? 0.76), 0.1, 1);
      const amp = Number(item.ripple ?? item.amplitude ?? 18);
      const freq = Number(item.frequency ?? 26);
      const gloss = clamp(Number(item.gloss ?? item.shimmer ?? 0.72), 0, 1.4);
      const stretch = Number(item.stretch ?? 1.0);
      const nW = noise2(Number(item.seed ?? seed) * 83 + 29);

      const sub = canvas(W, H);
      const sx = sub.getContext('2d');
      const img = sx.createImageData(W, H);
      const d = img.data;
      const spanY = Math.max(8, yEnd - y0);

      for (let y = Math.max(0, Math.floor(y0)); y < yEnd; y++) {
        const t = clamp((y - y0) / spanY);
        const persp = Math.pow(t, 0.46);
        const wavePhaseY = Math.pow(Math.max(0.002, t), 0.34) * freq * 6.283;
        const fresnel = 0.18 + 0.58 * Math.pow(1 - t, 1.85);
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          let maskA = 1;
          if (maskData) {
            maskA = maskData[i + 3] / 255;
            if (maskA <= 0.004) continue;
          }
          // Painterly 2D horizontal brush-stroke grouping (`手描き水面`) so reflections read as wet gouache ribbons, not CG glass
          const strokeBand = Math.max(1.8, 1.8 + 4.2 * persp);
          const qy = y0 + Math.floor((y - y0) / strokeBand) * strokeBand;
          const nVal = fbm(nW, x / (44 + 110 * persp), (qy - y0) / (10 + 18 * persp), 1, 3) - 0.5;
          const bristle = (fbm(nW, x / 18 + 31.7, (y - y0) * 0.55, 1, 2) - 0.5) * 0.12;
          const swell = Math.sin(wavePhaseY + x * 0.022 + nVal * 5.4) * 0.62 + Math.sin(wavePhaseY * 2.1 - x * 0.035 + nVal * 3.2) * 0.38;
          const dx = (swell * 0.68 + nVal * 1.2) * amp * (0.20 + 0.80 * persp);
          const dy = swell * amp * 0.30 * persp;
          const reflY = clamp(Math.round(y0 - (qy - y0) * stretch + dy), 0, Math.max(0, Math.floor(y0) - 1));
          const reflX = clamp(Math.round(x + dx), 0, W - 1);
          const si = (reflY * W + reflX) * 4;
          // Blur/average 3 horizontal taps so reflected roofs & glowing windows form liquid painterly bands
          const sxL = clamp(reflX - Math.round(2 + 4 * persp), 0, W - 1);
          const sxR = clamp(reflX + Math.round(2 + 4 * persp), 0, W - 1);
          const siL = (reflY * W + sxL) * 4, siR = (reflY * W + sxR) * 4;
          const rr = src[si] * 0.5 + (src[siL] + src[siR]) * 0.25;
          const rg = src[si + 1] * 0.5 + (src[siL + 1] + src[siR + 1]) * 0.25;
          const rb = src[si + 2] * 0.5 + (src[siL + 2] + src[siR + 2]) * 0.25;
          const reflLum = (0.2126 * rr + 0.7152 * rg + 0.0722 * rb) / 255;

          const waterBase = mixRgb(deepRgb, skyTint, fresnel * 0.65);
          const kRefl = clamp(reflStr * (0.34 + 0.46 * fresnel + reflLum * 0.38));
          let outR = waterBase[0] + (rr - waterBase[0]) * kRefl;
          let outG = waterBase[1] + (rg - waterBase[1]) * kRefl;
          let outB = waterBase[2] + (rb - waterBase[2]) * kRefl;

          // Specular liquid glint crests where bright windows/lanterns/sky catch ripple ridges
          const crest = smooth(0.28, 0.78, swell * 0.5 + 0.5 + nVal * 0.35);
          if (reflLum > 0.48 && crest > 0.12 && gloss > 0) {
            const glint = smooth(0.48, 0.90, reflLum) * crest * gloss * (0.58 + 0.52 * (1 - t * 0.25));
            outR += (Math.min(255, rr * 1.28 + 34) - outR) * clamp(glint);
            outG += (Math.min(255, rg * 1.22 + 26) - outG) * clamp(glint);
            outB += (Math.min(255, rb * 1.14 + 16) - outB) * clamp(glint);
          }

          // Subtle bank/waterline contact darkening + gentle ripple trough shading
          const isWet = item.mode === 'wet' || item.mode === 'puddle';
          const bankDist = y - y0;
          const contactAo = isWet ? 1 : (0.74 + 0.26 * smooth(0, 14, bankDist));
          const waveShade = 0.91 + 0.14 * crest + bristle;
          const wetAlpha = isWet ? clamp(reflLum * 0.72 + fresnel * 0.35) * Number(item.opacity ?? 0.55) : Number(item.opacity ?? 1);
          d[i] = clamp(Math.round(outR * contactAo * waveShade), 0, 255);
          d[i + 1] = clamp(Math.round(outG * contactAo * waveShade), 0, 255);
          d[i + 2] = clamp(Math.round(outB * contactAo * waveShade), 0, 255);
          d[i + 3] = Math.round(clamp(maskA * wetAlpha) * 255);
        }
      }
      sx.putImageData(img, 0, 0);
      const cx = layer.getContext('2d');
      cx.save();
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'normal'] ?? 'source-over';
      cx.drawImage(sub, 0, 0);
      cx.restore();
    }

    /** Painterly Studio Ghibli leaf-cluster & willow crown generator with interior shadow depth and natural sky-holes. */
    function foliage(layer, rawItem, relief) {
      const item = rawItem.foliage && typeof rawItem.foliage === 'object' ? { ...rawItem, ...rawItem.foliage } : rawItem;
      const kind = String(item.kind ?? 'leaf');
      const frnd = rng((Number(item.seed ?? seed) * 1664525 + 1013904223) >>> 0);
      const rawCols = item.colors ?? item.stops;
      const cols = Array.isArray(rawCols) && rawCols.length >= 3
        ? rawCols.map(parseColor)
        : [[18, 28, 36], [34, 54, 58], [66, 98, 86], [134, 172, 132]];
      while (cols.length < 4) cols.push(mixRgb(cols[cols.length - 1], [235, 245, 220], 0.35));
      const ptLight = Array.isArray(item.light) && item.light.length >= 2 ? item.light.map(Number) : null;
      const dirL = !ptLight ? dirOf(item.light ?? -55, [-0.55, -0.83]) : null;
      const density = clamp(Number(item.density ?? 0.85), 0.2, 1.5);
      const wind = Number(item.wind ?? 0);

      const anchors = [];
      const center = item.center ?? item.at;
      if (Array.isArray(item.points) && item.points.length >= 2) {
        const baseR = Number(item.radius ?? item.size ?? 38);
        const samples = resample(item.points, Math.max(8, baseR * 0.48), false, true);
        for (const s of samples) anchors.push([s.x, s.y, baseR * (0.72 + frnd() * 0.52)]);
      } else if (Array.isArray(center) && center.length >= 2) {
        const rawR = item.radius ?? item.size ?? 70;
        const rx = Array.isArray(rawR) ? Number(rawR[0]) : Number(rawR);
        const ry = Array.isArray(rawR) ? Number(rawR[1]) : Number(rawR) * 0.82;
        const lobes = Math.max(5, Math.round(7 * density));
        anchors.push([Number(center[0]), Number(center[1]), Math.min(rx, ry) * 0.72]);
        for (let k = 0; k < lobes; k++) {
          const a = (k / lobes) * Math.PI * 2 + (frnd() - 0.5) * 0.55;
          const d = 0.42 + frnd() * 0.46;
          anchors.push([Number(center[0]) + Math.cos(a) * rx * d, Number(center[1]) + Math.sin(a) * ry * d, Math.min(rx, ry) * (0.38 + frnd() * 0.34)]);
        }
      }
      if (!anchors.length) return;
      if (relief && item.relief !== false) for (const [x, y, radius] of anchors) {
        relief.dome(x, y, radius, radius * (kind === 'cypress' ? 1.45 : 0.86), {
          z: item.z ?? 0, height: 4 * radius / Math.max(W, H), roughness: item.roughness ?? 0.8, blend: clamp(item.opacity ?? 1),
        });
      }

      const cx = layer.getContext('2d');
      cx.save();
      cx.globalAlpha = clamp(Number(item.opacity ?? 1));

      // Optional painterly gnarled trunk, buttress roots & primary boughs under the crown
      if (item.trunk) {
        const tSpec = typeof item.trunk === 'object' && !Array.isArray(item.trunk) ? item.trunk : {};
        const cxMean = anchors.reduce((s, a) => s + a[0], 0) / anchors.length;
        const cyMean = anchors.reduce((s, a) => s + a[1], 0) / anchors.length;
        const maxR = Math.max(...anchors.map((a) => a[2]));
        const basePt = Array.isArray(item.trunk) && item.trunk.length >= 2
          ? [Number(item.trunk[0]), Number(item.trunk[1])]
          : Array.isArray(tSpec.base) && tSpec.base.length >= 2
            ? [Number(tSpec.base[0]), Number(tSpec.base[1])]
            : [cxMean - wind * maxR * 0.25, cyMean + maxR * 1.65];
        const barkLit = parseColor(tSpec.lit ?? tSpec.color ?? '#7b5b43');
        const barkMid = parseColor(tSpec.mid ?? mixRgb(barkLit, [48, 36, 34], 0.45));
        const barkShd = parseColor(tSpec.shadow ?? mixRgb(barkLit, [22, 26, 38], 0.68));
        const baseW = Number(tSpec.width ?? Math.max(8, maxR * 0.28));
        const lxSign = (ptLight ? (ptLight[0] < basePt[0] ? -1 : 1) : (dirL[0] < 0 ? -1 : 1));
        const midX = (basePt[0] + cxMean) * 0.5 + Number(tSpec.lean ?? -wind * maxR * 0.22) + (frnd() - 0.5) * baseW * 0.5;
        const midY = (basePt[1] + cyMean) * 0.52;
        const drawTaperLimb = (x0, y0, xm, ym, x1, y1, w0, w1, col) => {
          const dx0 = xm - x0, dy0 = ym - y0, l0 = Math.hypot(dx0, dy0) || 1;
          const nx0 = -dy0 / l0, ny0 = dx0 / l0;
          const dx1 = x1 - xm, dy1 = y1 - ym, l1 = Math.hypot(dx1, dy1) || 1;
          const nx1 = -dy1 / l1, ny1 = dx1 / l1;
          cx.fillStyle = col;
          cx.beginPath();
          cx.moveTo(x0 + nx0 * w0 * 0.5, y0 + ny0 * w0 * 0.5);
          cx.quadraticCurveTo(xm + nx0 * (w0 * 0.34 + w1 * 0.2), ym + ny0 * (w0 * 0.34 + w1 * 0.2), x1 + nx1 * w1 * 0.5, y1 + ny1 * w1 * 0.5);
          cx.lineTo(x1 - nx1 * w1 * 0.5, y1 - ny1 * w1 * 0.5);
          cx.quadraticCurveTo(xm - nx0 * (w0 * 0.34 + w1 * 0.2), ym - ny0 * (w0 * 0.34 + w1 * 0.2), x0 - nx0 * w0 * 0.5, y0 - ny0 * w0 * 0.5);
          cx.closePath();
          cx.fill();
        };
        // Flared roots gripping the earth
        if (tSpec.roots !== false) {
          for (const side of [-1, 0, 1]) {
            const rx1 = basePt[0] + side * baseW * (1.05 + frnd() * 0.45);
            const ry1 = basePt[1] + baseW * (0.22 + frnd() * 0.16);
            drawTaperLimb(basePt[0] + side * baseW * 0.18, basePt[1] - baseW * 0.45, basePt[0] + side * baseW * 0.55, basePt[1], rx1, ry1, baseW * 0.46, baseW * 0.12, rgbCss(side === lxSign ? barkLit : barkShd, 0.96));
          }
        }
        // Core shadow trunk + sunlit half-plane + forked primary boughs
        drawTaperLimb(basePt[0], basePt[1], midX, midY, cxMean, cyMean + maxR * 0.15, baseW, baseW * 0.36, rgbCss(barkShd, 0.98));
        drawTaperLimb(basePt[0] + lxSign * baseW * 0.12, basePt[1], midX + lxSign * baseW * 0.1, midY, cxMean + lxSign * baseW * 0.06, cyMean + maxR * 0.15, baseW * 0.58, baseW * 0.18, rgbCss(barkMid, 0.92));
        drawTaperLimb(basePt[0] + lxSign * baseW * 0.24, basePt[1] - baseW * 0.08, midX + lxSign * baseW * 0.18, midY, cxMean + lxSign * baseW * 0.1, cyMean + maxR * 0.22, baseW * 0.26, baseW * 0.08, rgbCss(barkLit, 0.88));
        const boughTargets = anchors.slice(1, Math.min(anchors.length, 4));
        for (const bt of boughTargets) {
          drawTaperLimb(cxMean, cyMean + maxR * 0.28, (cxMean + bt[0]) * 0.5, cyMean + maxR * 0.08, bt[0], bt[1] + bt[2] * 0.15, baseW * 0.34, baseW * 0.11, rgbCss(barkShd, 0.94));
        }
      }
      const drawLeafDab = (px, py, rw, rh, ang, rgb, alpha, shapeKind = 'leaf') => {
        cx.save();
        cx.translate(px, py);
        cx.rotate(ang);
        cx.fillStyle = rgbCss(rgb, alpha);
        cx.beginPath();
        if (shapeKind === 'ivy') {
          // 3-lobed organic ivy leaf silhouette
          cx.moveTo(-rw * 0.7, 0);
          cx.quadraticCurveTo(-rw * 0.2, -rh * 1.15, rw * 0.2, -rh * 0.45);
          cx.quadraticCurveTo(rw * 0.75, -rh * 0.6, rw, 0);
          cx.quadraticCurveTo(rw * 0.75, rh * 0.6, rw * 0.2, rh * 0.45);
          cx.quadraticCurveTo(-rw * 0.2, rh * 1.15, -rw * 0.7, 0);
        } else if (shapeKind === 'blossom') {
          for (let p = 0; p < 5; p++) {
            const pa = (p / 5) * Math.PI * 2;
            const pr = rw * 0.58;
            cx.moveTo(0, 0);
            cx.ellipse(Math.cos(pa) * pr * 0.62, Math.sin(pa) * pr * 0.62, pr * 0.52, pr * 0.34, pa, 0, Math.PI * 2);
          }
        } else {
          cx.moveTo(-rw, 0);
          cx.quadraticCurveTo(0, -rh, rw, 0);
          cx.quadraticCurveTo(0, rh * 0.85, -rw, 0);
        }
        cx.fill();
        cx.restore();
      };

      // Subtle dark interior branches/stems behind foliage clusters so canopies feel anchored & botanical
      if (kind !== 'ivy' && kind !== 'grass' && anchors.length >= 2) {
        cx.save();
        cx.strokeStyle = rgbCss(mixRgb(cols[0], [28, 22, 18], 0.5), 0.58);
        cx.lineCap = 'round';
        for (let aIdx = 1; aIdx < Math.min(anchors.length, 6); aIdx++) {
          const [ax0, ay0] = anchors[0], [ax1, ay1, ar1] = anchors[aIdx];
          cx.lineWidth = Math.max(1.2, ar1 * 0.08);
          cx.beginPath();
          cx.moveTo(ax0, ay0 + ar1 * 0.25);
          cx.quadraticCurveTo((ax0 + ax1) * 0.5, (ay0 + ay1) * 0.5 + ar1 * 0.14, ax1, ay1);
          cx.stroke();
        }
        cx.restore();
      }

      // 4 depth passes: deep core -> mid clusters (leaving sky breaks) -> lit outer clusters + backlit translucent rim tips (`透過光`)
      const leafShape = kind === 'ivy' ? 'ivy' : kind === 'blossom' ? 'blossom' : 'leaf';
      const translucentRgb = mixRgb(cols[3], [248, 255, 210], 0.32);
      for (let pass = 0; pass < 3; pass++) {
        for (const [ax, ay, ar] of anchors) {
          const count = Math.round((pass === 0 ? 16 : pass === 1 ? 22 : 16) * density);
          for (let i = 0; i < count; i++) {
            const ang = frnd() * Math.PI * 2;
            const rad = ar * (pass === 0 ? Math.pow(frnd(), 0.7) * 0.82 : (0.24 + frnd() * 0.86));
            const lx = ax + Math.cos(ang) * rad;
            const ly = ay + Math.sin(ang) * rad * (kind === 'cypress' ? 1.45 : 0.86);
            // Leave small breathing sky-holes in outer crown
            if (pass > 0 && ((Math.sin(lx * 0.09 + ly * 0.07) + Math.cos(lx * 0.05 - ly * 0.11)) > 1.44)) continue;
            let ux, uy;
            if (ptLight) {
              const dx = ptLight[0] - lx, dy = ptLight[1] - ly, dl = Math.hypot(dx, dy) || 1;
              ux = dx / dl; uy = dy / dl;
            } else {
              ux = dirL[0]; uy = dirL[1];
            }
            const nx = (lx - ax) / Math.max(1, ar), ny = (ly - ay) / Math.max(1, ar);
            const lit = clamp(nx * ux + ny * uy * 1.15 + 0.35);
            const colIdx = pass === 0 ? 0 : lit > 0.72 && pass === 2 ? 3 : lit > 0.38 ? 2 : 1;
            const leafW = Math.max(2.6, ar * (pass === 0 ? 0.28 : pass === 1 ? 0.20 : 0.14) * (0.7 + frnd() * 0.65));
            const leafH = leafW * (kind === 'pine' || kind === 'cypress' ? 0.30 : kind === 'ivy' ? 0.72 : 0.56);
            const leafAng = kind === 'pine' ? -0.15 + (frnd() - 0.5) * 0.5 : kind === 'cypress' ? -Math.PI * 0.5 + (frnd() - 0.5) * 0.55 : Math.atan2(ny, nx) + (frnd() - 0.5) * 1.1;
            const dabCol = pass === 2 && lit > 0.82 && frnd() < 0.45 ? translucentRgb : cols[colIdx];
            drawLeafDab(lx, ly, leafW, leafH, leafAng, dabCol, pass === 0 ? 0.92 : 0.88, leafShape);
          }
        }
      }
      if (kind === 'ivy') {
        // Cascading organic ivy vine tendrils with alternating 3-lobed leaves tapering toward the tip
        for (const [ax, ay, ar] of anchors) {
          const vinesN = Math.max(4, Math.round(7 * density));
          for (let v = 0; v < vinesN; v++) {
            const vx0 = ax + (frnd() - 0.5) * ar * 1.5;
            const vy0 = ay + (frnd() - 0.2) * ar * 0.6;
            const drop = ar * (1.1 + frnd() * 1.7);
            const sway = wind * drop * 0.35 + (frnd() - 0.5) * ar * 0.55;
            cx.strokeStyle = rgbCss(cols[0], 0.68);
            cx.lineWidth = Math.max(1.0, ar * 0.045);
            cx.beginPath();
            cx.moveTo(vx0, vy0);
            cx.quadraticCurveTo(vx0 + sway * 0.45, vy0 + drop * 0.52, vx0 + sway, vy0 + drop);
            cx.stroke();
            const leavesN = Math.max(5, Math.round(drop / 10));
            for (let k = 1; k <= leavesN; k++) {
              const t = k / leavesN;
              const qx = (1 - t) * (1 - t) * vx0 + 2 * (1 - t) * t * (vx0 + sway * 0.45) + t * t * (vx0 + sway);
              const qy = (1 - t) * (1 - t) * vy0 + 2 * (1 - t) * t * (vy0 + drop * 0.52) + t * t * (vy0 + drop);
              const side = (k % 2 === 0 ? 1 : -1) * (0.45 + frnd() * 0.45);
              const lw = (6.8 - t * 3.4) * (0.8 + frnd() * 0.4);
              drawLeafDab(qx + side * lw * 0.35, qy, lw, lw * 0.72, Math.PI * 0.5 + side, cols[t > 0.72 ? 3 : t > 0.35 ? 2 : 1], 0.90, 'ivy');
            }
          }
        }
      }
      if (kind === 'willow') {
        for (const [ax, ay, ar] of anchors) {
          const strandsN = Math.max(5, Math.round(9 * density));
          for (let s = 0; s < strandsN; s++) {
            const sx0 = ax + (frnd() - 0.5) * ar * 1.65;
            const sy0 = ay + (frnd() - 0.35) * ar * 0.75;
            const drop = ar * (1.15 + frnd() * 1.35);
            const sway = wind * drop * 0.35 + (frnd() - 0.5) * ar * 0.35;
            cx.strokeStyle = rgbCss(cols[0], 0.55);
            cx.lineWidth = 1.0;
            cx.beginPath();
            cx.moveTo(sx0, sy0);
            cx.quadraticCurveTo(sx0 + sway * 0.45, sy0 + drop * 0.55, sx0 + sway, sy0 + drop);
            cx.stroke();
            const leavesN = Math.max(5, Math.round(drop / 11));
            for (let k = 1; k <= leavesN; k++) {
              const t = k / leavesN;
              const qx = (1 - t) * (1 - t) * sx0 + 2 * (1 - t) * t * (sx0 + sway * 0.45) + t * t * (sx0 + sway);
              const qy = (1 - t) * (1 - t) * sy0 + 2 * (1 - t) * t * (sy0 + drop * 0.55) + t * t * (sy0 + drop);
              const side = (k % 2 === 0 ? 1 : -1) * (0.35 + frnd() * 0.35);
              drawLeafDab(qx, qy, 5.5 + (1 - t) * 3.5, 2.1, Math.PI * 0.5 + side + wind * 0.25, cols[t > 0.65 ? 2 : 1], 0.86);
            }
          }
        }
      }
      cx.restore();
    }

    /** Soft Yoshida-style airbrush glaze (`オーバーレイ 光 / 色`) for warm sunlit blooms, shadow pools, or spotlighting. */
    function glaze(layer, rawItem) {
      const item = rawItem.glaze && typeof rawItem.glaze === 'object' ? { ...rawItem, ...rawItem.glaze } : rawItem;
      const rgb = parseColor(item.color ?? '#ffe29e');
      const strength = clamp(Number(item.strength ?? item.opacity ?? 0.34), 0, 1);
      if (strength <= 0.002) return;
      const cx = layer.getContext('2d');
      cx.save();
      if (Array.isArray(item.region) && item.region.length >= 3) {
        cx.beginPath();
        item.region.forEach((pt, i) => (i ? cx.lineTo(pt[0], pt[1]) : cx.moveTo(pt[0], pt[1])));
        cx.closePath();
        cx.clip();
      }
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'overlay'] ?? 'overlay';
      if (Array.isArray(item.from) && Array.isArray(item.to)) {
        const g = cx.createLinearGradient(Number(item.from[0]), Number(item.from[1]), Number(item.to[0]), Number(item.to[1]));
        const rgb2 = item.color2 ? parseColor(item.color2) : rgb;
        g.addColorStop(0, rgbCss(rgb, strength));
        g.addColorStop(1, rgbCss(rgb2, item.color2 ? strength : 0));
        cx.fillStyle = g;
        cx.fillRect(0, 0, W, H);
      } else {
        const at = Array.isArray(item.at ?? item.center) ? (item.at ?? item.center).map(Number) : [W * 0.5, H * 0.42];
        const rawR = item.radius ?? item.r ?? [W * 0.34, H * 0.34];
        const rx = Math.max(8, Array.isArray(rawR) ? Number(rawR[0]) : Number(rawR));
        const ry = Math.max(8, Array.isArray(rawR) ? Number(rawR[1]) : rx);
        const angle = ((Number(item.angle ?? 0)) * Math.PI) / 180;
        cx.translate(at[0], at[1]);
        if (angle) cx.rotate(angle);
        cx.scale(rx, ry);
        const g = cx.createRadialGradient(0, 0, 0, 0, 0, 1);
        g.addColorStop(0, rgbCss(rgb, strength));
        g.addColorStop(0.55, rgbCss(rgb, strength * 0.48));
        g.addColorStop(1, rgbCss(rgb, 0));
        cx.fillStyle = g;
        cx.beginPath();
        cx.arc(0, 0, 1, 0, Math.PI * 2);
        cx.fill();
      }
      cx.restore();
    }

    /** Seeded airborne light dust, embers, drifting snow, and soft foreground bokeh orbs (`光の粒子 + ボケ`). */
    function motes(layer, rawItem) {
      const item = rawItem.motes && typeof rawItem.motes === 'object' ? { ...rawItem, ...rawItem.motes } : rawItem;
      const mrnd = rng((Number(item.seed ?? seed) * 2654435761 + 97) >>> 0);
      const count = clamp(Math.round(Number(item.count ?? 42)), 1, 320);
      const rgb = parseColor(item.color ?? '#fff2cf');
      const rgb2 = item.color2 ? parseColor(item.color2) : [255, 255, 255];
      const strength = clamp(Number(item.strength ?? item.opacity ?? 0.72), 0, 1);
      const bokehFrac = clamp(Number(item.bokeh ?? 0.22), 0, 1);
      const sizeArr = Array.isArray(item.size) ? item.size.map(Number) : [1.1, Number(item.size ?? 3.8)];
      const minS = Math.max(0.6, sizeArr[0]), maxS = Math.max(minS + 0.4, sizeArr[1]);
      const box = Array.isArray(item.box) && item.box.length === 4 ? item.box.map(Number) : [0, 0, W, H];
      const focus = Array.isArray(item.focus ?? item.at) ? (item.focus ?? item.at).map(Number) : null;
      const focusR = Number(item.radius ?? Math.min(W, H) * 0.42);
      const cx = layer.getContext('2d');
      cx.save();
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'screen'] ?? 'screen';
      for (let k = 0; k < count; k++) {
        let mx, my;
        if (focus) {
          const ang = mrnd() * Math.PI * 2;
          const dist = Math.pow(mrnd(), 0.72) * focusR;
          mx = focus[0] + Math.cos(ang) * dist;
          my = focus[1] + Math.sin(ang) * dist;
        } else {
          mx = box[0] + mrnd() * box[2];
          my = box[1] + mrnd() * box[3];
        }
        const isBokeh = mrnd() < bokehFrac;
        const r = isBokeh ? maxS * (2.4 + mrnd() * 3.8) : minS + Math.pow(mrnd(), 1.6) * (maxS - minS);
        const col = mixRgb(rgb, rgb2, mrnd() * 0.45);
        const a = strength * (isBokeh ? 0.14 + mrnd() * 0.22 : 0.35 + mrnd() * 0.65);
        const g = cx.createRadialGradient(mx, my, 0, mx, my, r * (isBokeh ? 1.45 : 2.3));
        if (isBokeh) {
          g.addColorStop(0, rgbCss(col, a * 0.62));
          g.addColorStop(0.68, rgbCss(col, a * 0.85));
          g.addColorStop(0.86, rgbCss(col, a * 0.38));
          g.addColorStop(1, rgbCss(col, 0));
        } else {
          g.addColorStop(0, rgbCss([255, 255, 255], a));
          g.addColorStop(0.32, rgbCss(col, a * 0.78));
          g.addColorStop(1, rgbCss(col, 0));
        }
        cx.fillStyle = g;
        cx.beginPath();
        cx.arc(mx, my, r * (isBokeh ? 1.45 : 2.3), 0, Math.PI * 2);
        cx.fill();
      }
      cx.restore();
    }

    /** Painterly Impressionist / gouache directional brushstroke dab field (`手绘块面笔触群`) clipped to any shape or region. */
    function dabs(layer, rawItem) {
      const item = rawItem.dabs && typeof rawItem.dabs === 'object' ? { ...rawItem, ...rawItem.dabs } : rawItem;
      let region = item.region;
      if (!region && typeof item.path === 'string') region = polyOf(item.path);
      if (!region && Array.isArray(item.box) && item.box.length === 4) {
        const [bx, by, bw, bh] = item.box.map(Number);
        region = [[bx, by], [bx + bw, by], [bx + bw, by + bh], [bx, by + bh]];
      }
      if (!region && Array.isArray(item.center)) {
        const r = Number(item.radius ?? 80);
        const rx = Array.isArray(item.radius) ? Number(item.radius[0]) : r;
        const ry = Array.isArray(item.radius) ? Number(item.radius[1]) : r;
        region = shapePolygon({ ellipse: [Number(item.center[0]), Number(item.center[1]), rx, ry] });
      }
      if (!Array.isArray(region) || region.length < 3) region = full;
      const [x0, y0, x1, y1] = bounds(region);
      const bw = Math.max(4, x1 - x0), bh = Math.max(4, y1 - y0);
      const drnd = rng((Number(item.seed ?? seed) * 1103515245 + 12345) >>> 0);
      const nFlow = noise2((Number(item.seed ?? seed) * 53 + 17) >>> 0);
      const rawCols = Array.isArray(item.colors) && item.colors.length ? item.colors.map(parseColor) : null;
      let cols = rawCols && rawCols.length >= 2 ? rawCols : null;
      if (!cols) {
        const base = rawCols?.[0] ?? parseColor(item.color ?? '#5a7262');
        const [h, s, l] = rgbToHsl(base[0], base[1], base[2]);
        cols = [
          hslToRgb((h + 0.03) % 1, clamp(s * 0.92), clamp(l * 0.68)),
          base,
          hslToRgb((h + 0.975) % 1, clamp(s * 1.08 + 0.04), clamp(l * 1.18)),
          hslToRgb((h + 0.96) % 1, clamp(s * 1.02 + 0.06), clamp(l * 1.38)),
        ];
      }
      const sizeRange = Array.isArray(item.size) ? item.size.map(Number) : [Number(item.size ?? 14) * 0.6, Number(item.size ?? 14) * 1.45];
      const minS = Math.max(2, sizeRange[0]), maxS = Math.max(minS + 1, sizeRange[1]);
      const aspect = clamp(Number(item.aspect ?? 2.6), 1.0, 8.0);
      const density = clamp(Number(item.density ?? 0.9), 0.1, 3.0);
      const area = bw * bh;
      const avgDab = ((minS + maxS) * 0.5) ** 2 / Math.max(1.2, aspect * 0.7);
      const count = clamp(Math.round(Number(item.count ?? (area / Math.max(12, avgDab)) * 0.95 * density)), 12, 1800);
      const baseAngle = ((Number(item.angle ?? -22)) * Math.PI) / 180;
      const flow = String(item.flow ?? 'wind');
      const ptLight = Array.isArray(item.light) && item.light.length >= 2 ? item.light.map(Number) : null;
      const dirL = !ptLight ? dirOf(item.light ?? -55, [-0.55, -0.83]) : null;
      const opacity = clamp(Number(item.opacity ?? 0.62), 0.05, 1);

      const cx = layer.getContext('2d');
      cx.save();
      if (item.clip !== false && region !== full) clipTo(cx, region);
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'normal'] ?? 'source-over';
      for (let i = 0; i < count; i++) {
        const px = x0 + drnd() * bw;
        const py = y0 + drnd() * bh;
        if (region !== full && !inside(region, px, py)) continue;
        const tS = drnd();
        const len = minS + tS * (maxS - minS);
        const wid = Math.max(1.4, len / aspect);
        let ang = baseAngle;
        if (flow === 'wind' || flow === 'curl') {
          ang += (fbm(nFlow, px / 90, py / 90, 1, 2) - 0.5) * 1.15;
        } else if (flow === 'radial' && ptLight) {
          ang = Math.atan2(py - ptLight[1], px - ptLight[0]) + (drnd() - 0.5) * 0.35;
        } else {
          ang += (drnd() - 0.5) * 0.32;
        }
        let lit = 0.5;
        if (ptLight) {
          const dist = Math.hypot(px - ptLight[0], py - ptLight[1]);
          lit = clamp(1 - dist / Math.max(120, Math.max(bw, bh) * 1.15));
        } else {
          const rx = (px - (x0 + bw * 0.5)) / Math.max(1, bw * 0.5);
          const ry = (py - (y0 + bh * 0.5)) / Math.max(1, bh * 0.5);
          lit = clamp(0.5 + (rx * dirL[0] + ry * dirL[1]) * 0.45);
        }
        const nPatch = fbm(nFlow, px / 52 + 7.3, py / 52 - 4.1, 1, 2);
        const cPos = clamp(lit * 0.62 + nPatch * 0.38 + (drnd() - 0.5) * 0.22) * (cols.length - 1);
        const cIdx = Math.min(cols.length - 2, Math.floor(cPos));
        const rgb = mixRgb(cols[cIdx], cols[cIdx + 1], cPos - cIdx);
        const jR = clamp(rgb[0] + (drnd() - 0.5) * 14, 0, 255);
        const jG = clamp(rgb[1] + (drnd() - 0.5) * 12, 0, 255);
        const jB = clamp(rgb[2] + (drnd() - 0.5) * 14, 0, 255);
        const dabA = opacity * (0.48 + 0.52 * (1 - tS * 0.35));
        cx.save();
        cx.translate(px, py);
        cx.rotate(ang);
        cx.fillStyle = rgbCss([jR, jG, jB], dabA);
        // Organic flat-brush bristle chisel stroke (tapered entry & exit)
        const hl = len * 0.5, hw = wid * 0.5;
        cx.beginPath();
        cx.moveTo(-hl, -hw * 0.35);
        cx.quadraticCurveTo(0, -hw * 1.15, hl, -hw * 0.2);
        cx.lineTo(hl * 0.92, hw * 0.45);
        cx.quadraticCurveTo(0, hw * 1.05, -hl * 0.95, hw * 0.35);
        cx.closePath();
        cx.fill();
        cx.restore();
      }
      cx.restore();
    }

    /** Clean directional cast / overhang contact shadow (`檐下/脚底闭塞落影`) using colored multiply blur. */
    function dropShadow(layer, rawItem) {
      const item = rawItem.shadow && typeof rawItem.shadow === 'object' ? { ...rawItem, ...rawItem.shadow } : rawItem;
      const poly = Array.isArray(item.region) ? item.region : typeof item.path === 'string' ? polyOf(item.path) : shapePolygon(item);
      if (!Array.isArray(poly) || poly.length < 3) return;
      const dx = Number(item.dx ?? 0);
      const dy = Number(item.dy ?? 10);
      const blurPx = clamp(Number(item.blur ?? 10), 0.5, 40);
      const opacity = clamp(Number(item.opacity ?? item.strength ?? 0.52), 0.02, 1);
      const col = parseColor(item.color ?? '#11192e');
      const buf = canvas(W, H);
      const bx = buf.getContext('2d');
      bx.fillStyle = rgbCss(col, 1);
      bx.beginPath();
      poly.forEach((pt, idx) => (idx ? bx.lineTo(pt[0] + dx, pt[1] + dy) : bx.moveTo(pt[0] + dx, pt[1] + dy)));
      bx.closePath();
      bx.fill();
      const blurred = blurClamped(buf, blurPx);
      const cx = layer.getContext('2d');
      cx.save();
      if (Array.isArray(item.clip) && item.clip.length >= 3) clipTo(cx, item.clip);
      cx.globalAlpha = opacity;
      cx.globalCompositeOperation = BLENDS_IN[item.blend ?? 'multiply'] ?? 'multiply';
      cx.drawImage(blurred, 0, 0);
      cx.restore();
    }

    /**
     * Soft translucent cloud brushwork (`s.cloud` / `fill: "cloud"`):
     * creamy non-speckled cloud belly, crisp sculpted cumulus crests on the light-facing side,
     * luminous thin-edge subsurface scattering (`透過光`), and wind-sheared fibrous wisps (`絮丝`) on trailing edges.
     */
    function cloud(layer, rawItem = {}) {
      const item = rawItem.cloud && typeof rawItem.cloud === 'object' ? { ...rawItem, ...rawItem.cloud } : rawItem;
      const region = Array.isArray(item.region)
        ? item.region
        : typeof item.path === 'string'
          ? polyOf(item.path)
          : shapePolygon(item);
      let colors = item.colors ?? item.stops;
      if (!colors) {
        if (item.lit || item.shadow || item.mid || item.rim) {
          const mid = item.mid ?? item.color ?? '#bccce3';
          colors = [
            item.shadow ?? mixRgb(parseColor(mid), [58, 74, 108], 0.55),
            mid,
            item.lit ?? mixRgb(parseColor(mid), [250, 252, 255], 0.68),
            item.rim ?? '#fffcf2',
          ];
        } else if (item.color) {
          const c = parseColor(item.color);
          colors = [
            mixRgb(c, [54, 68, 102], 0.52),
            c,
            mixRgb(c, [248, 250, 255], 0.62),
            '#fffdf6',
          ];
        } else {
          colors = ['#6e82a6', '#b8cae3', '#f0f5fc', '#fffdf5'];
        }
      }
      billow(layer, {
        ...item,
        mode: item.mode ?? 'painterly',
        cloudShape: true,
        wisps: item.wisps ?? item.wisp ?? 0.68,
        translucency: item.translucency ?? 0.62,
        edge: item.edge ?? 0.84,
        turbulence: item.turbulence ?? 0.42,
        colors,
        ...(region ? { region } : {}),
      });
    }

    /**
     * Surface-landing structured light projection (`s.projectLight` / `s.dapple` / `s.castLight`):
     * projects perspective window-pane gobos (`window`), foliage sun-dapples (`dapple` / `木漏れ日`),
     * warm lantern/shopfront pools (`lantern`), or piercing cloud-rift shafts (`rift`) directly ONTO
     * painted surfaces (`onto` layer masks + silhouette wrap + underlying brushstroke relief normals).
     */
    function projectLight(layer, rawItem = {}, done = new Map(), composite = null) {
      const base = rawItem.projectLight && typeof rawItem.projectLight === 'object'
        ? { ...rawItem, ...rawItem.projectLight }
        : rawItem.dapple && typeof rawItem.dapple === 'object'
          ? { pattern: 'dapple', ...rawItem, ...rawItem.dapple }
          : rawItem;
      const poly = Array.isArray(base.quad) && base.quad.length >= 3
        ? base.quad
        : Array.isArray(base.region) && base.region.length >= 3
          ? base.region
          : typeof base.path === 'string'
            ? polyOf(base.path)
            : shapePolygon(base);
      const hasFromTo = Array.isArray(base.from) && base.from.length >= 2 && Array.isArray(base.to) && base.to.length >= 2;
      const pattern = String(
        base.pattern ?? base.kind ?? (base.panes ? 'window' : hasFromTo ? 'rift' : poly ? (base.dapple ? 'dapple' : 'window') : 'lantern'),
      ).toLowerCase();
      const strength = clamp(Number(base.strength ?? base.opacity ?? 0.68), 0.04, 1.5);
      const col = parseColor(base.color ?? '#ffe6a8');
      const softPx = clamp(Number(base.softness ?? base.blur ?? (pattern === 'window' ? 5.5 : pattern === 'dapple' ? 4.5 : 10)), 0, 42);
      const wrap = clamp(Number(base.wrap ?? 0.68), 0, 1.2);
      const reliefAmt = clamp(Number(base.relief ?? 0.72), 0, 1.4);
      const n1 = noise2((Number(base.seed ?? seed) * 59 + 17) >>> 0);
      const n2 = noise2((Number(base.seed ?? seed) * 97 + 43) >>> 0);

      // Resolve light origin for directional wrap & relief normal dot-product
      let lightPt = null;
      let lightDir = dirOf(base.light ?? -55, [-0.55, -0.83]);
      if (Array.isArray(base.light) && base.light.length >= 2) lightPt = [Number(base.light[0]), Number(base.light[1])];
      else if (Array.isArray(base.from) && base.from.length >= 2) lightPt = [Number(base.from[0]), Number(base.from[1])];
      else if (Array.isArray(base.at) && base.at.length >= 2) lightPt = [Number(base.at[0]), Number(base.at[1])];

      // Resolve `onto` target surface layers
      const ontoRaw = base.onto ?? base.target ?? base.occlude;
      const ontoNames = typeof ontoRaw === 'string' && ontoRaw !== 'below' && ontoRaw !== 'all'
        ? [ontoRaw]
        : Array.isArray(ontoRaw)
          ? ontoRaw.map(String)
          : [];
      const ontoCanvases = ontoNames.map((nm) => done.get(nm)).filter(Boolean);

      // Compute active bounding box `[bx0..bx1, by0..by1]`
      let bx0 = 0, by0 = 0, bx1 = W, by1 = H;
      const pad = Math.ceil(softPx * 2 + 12);
      const atPt = Array.isArray(base.at) && base.at.length >= 2 ? [Number(base.at[0]), Number(base.at[1])] : [W * 0.5, H * 0.5];
      const rad = Array.isArray(base.radius)
        ? [Math.max(12, Number(base.radius[0])), Math.max(12, Number(base.radius[1]))]
        : [Math.max(12, Number(base.radius ?? Math.min(W, H) * 0.32)), Math.max(12, Number(base.radius ?? Math.min(W, H) * 0.32))];
      const fromPt = hasFromTo ? [Number(base.from[0]), Number(base.from[1])] : atPt;
      const toPt = hasFromTo ? [Number(base.to[0]), Number(base.to[1])] : [atPt[0], atPt[1] + rad[1]];
      const w0 = Array.isArray(base.width) ? Math.max(4, Number(base.width[0])) : Math.max(8, Number(base.width0 ?? (Number(base.width ?? 120) * 0.42)));
      const w1 = Array.isArray(base.width) && base.width.length >= 2 ? Math.max(6, Number(base.width[1])) : Math.max(12, Number(base.width1 ?? base.width ?? 220));

      if (poly) {
        const [rx0, ry0, rx1, ry1] = bounds(poly);
        bx0 = clamp(Math.floor(rx0 - pad), 0, W);
        by0 = clamp(Math.floor(ry0 - pad), 0, H);
        bx1 = clamp(Math.ceil(rx1 + pad), 0, W);
        by1 = clamp(Math.ceil(ry1 + pad), 0, H);
      } else if (pattern === 'rift' || pattern === 'slash' || pattern === 'spot') {
        const maxW = Math.max(w0, w1) * 0.65 + pad;
        bx0 = clamp(Math.floor(Math.min(fromPt[0], toPt[0]) - maxW), 0, W);
        by0 = clamp(Math.floor(Math.min(fromPt[1], toPt[1]) - maxW), 0, H);
        bx1 = clamp(Math.ceil(Math.max(fromPt[0], toPt[0]) + maxW), 0, W);
        by1 = clamp(Math.ceil(Math.max(fromPt[1], toPt[1]) + maxW), 0, H);
      } else if (Array.isArray(base.at) || base.radius !== undefined) {
        bx0 = clamp(Math.floor(atPt[0] - rad[0] * 1.18 - pad), 0, W);
        by0 = clamp(Math.floor(atPt[1] - rad[1] * 1.18 - pad), 0, H);
        bx1 = clamp(Math.ceil(atPt[0] + rad[0] * 1.18 + pad), 0, W);
        by1 = clamp(Math.ceil(atPt[1] + rad[1] * 1.18 + pad), 0, H);
      }
      const bw = bx1 - bx0, bh = by1 - by0;
      if (bw < 2 || bh < 2) return;

      // Optional 3x3 projective homography when `poly` is a 4-point perspective quad (`pr.floor`, `pr.wall`, etc.)
      let invH = null;
      if (poly && poly.length === 4) {
        let quad = poly.map((pt) => [Number(pt[0]), Number(pt[1])]);
        if ((quad[0][1] + quad[1][1]) * 0.5 > (quad[2][1] + quad[3][1]) * 0.5) {
          quad = [quad[3], quad[2], quad[1], quad[0]];
        }
        if (quad[0][0] > quad[1][0] && quad[3][0] > quad[2][0]) {
          quad = [quad[1], quad[0], quad[3], quad[2]];
        }
        const [p0, p1, p2, p3] = quad;
        const dx1 = p1[0] - p2[0], dx2 = p3[0] - p2[0], sx = p0[0] - p1[0] + p2[0] - p3[0];
        const dy1 = p1[1] - p2[1], dy2 = p3[1] - p2[1], sy = p0[1] - p1[1] + p2[1] - p3[1];
        const det = dx1 * dy2 - dx2 * dy1;
        if (Math.abs(det) > 1e-4) {
          const g = (sx * dy2 - dx2 * sy) / det;
          const h = (dx1 * sy - sx * dy1) / det;
          const a = p1[0] - p0[0] + g * p1[0], b = p3[0] - p0[0] + h * p3[0], c = p0[0];
          const dH = p1[1] - p0[1] + g * p1[1], e = p3[1] - p0[1] + h * p3[1], f = p0[1];
          invH = {
            A: e - f * h, B: c * h - b, C: b * f - c * e,
            D: f * g - dH, E: a - c * g, F: c * dH - a * f,
            G: dH * h - e * g, H: b * g - a * h, I: a * e - b * dH,
          };
        }
      }
      const projectUV = (wx, wy) => {
        if (!invH) {
          if (!poly) return [(wx - bx0) / bw, (wy - by0) / bh];
          const [rx0, ry0, rx1, ry1] = bounds(poly);
          return [(wx - rx0) / Math.max(1, rx1 - rx0), (wy - ry0) / Math.max(1, ry1 - ry0)];
        }
        const den = invH.G * wx + invH.H * wy + invH.I;
        if (Math.abs(den) < 1e-6) return [-1, -1];
        return [(invH.A * wx + invH.B * wy + invH.C) / den, (invH.D * wx + invH.E * wy + invH.F) / den];
      };

      // Step 1: Build raw structured gobo light mask `rawG` in `[bx0..bx1, by0..by1]`
      const rawG = new Float32Array(bw * bh);
      const panes = Array.isArray(base.panes) && base.panes.length >= 2
        ? [Math.max(1, Math.round(Number(base.panes[0]))), Math.max(1, Math.round(Number(base.panes[1])))]
        : [Math.max(1, Math.round(Number(base.cols ?? 3))), Math.max(1, Math.round(Number(base.rows ?? 2)))];
      const mullion = clamp(Number(base.mullion ?? 0.085), 0.015, 0.32);
      const dappleAmt = clamp(Number(base.dapple ?? (pattern === 'window' ? 0.18 : 0.75)), 0, 1);
      const dScale = Math.max(10, Number(base.scale ?? 38));
      const rDx = toPt[0] - fromPt[0], rDy = toPt[1] - fromPt[1];
      const rLen = Math.max(1, Math.hypot(rDx, rDy));
      const rUx = rDx / rLen, rUy = rDy / rLen;

      for (let y = 0; y < bh; y++) {
        const wy = by0 + y;
        for (let x = 0; x < bw; x++) {
          const wx = bx0 + x;
          const idx = y * bw + x;
          let gVal = 0;

          if (pattern === 'window' || pattern === 'grille') {
            if (poly && !invH && !inside(poly, wx, wy)) continue;
            const [u, v] = projectUV(wx, wy);
            if (u < 0 || u > 1 || v < 0 || v > 1) continue;
            if (base.arch) {
              const archH = 0.34;
              if (v < archH) {
                const au = (u - 0.5) / 0.5;
                const av = (archH - v) / archH;
                if (au * au + av * av > 1) continue;
              }
            }
            const mu = u * panes[0], mv = v * panes[1];
            const fu = mu - Math.floor(mu), fv = mv - Math.floor(mv);
            const barU = panes[0] > 1 ? smooth(mullion * 0.42, mullion * 0.95, Math.min(fu, 1 - fu)) : 1;
            const barV = panes[1] > 1 ? smooth(mullion * 0.42, mullion * 0.95, Math.min(fv, 1 - fv)) : 1;
            // Distance attenuation across the projected window patch (`v=0` brighter near sill, `v=1` softer far edge)
            const throwFade = 1 - 0.28 * clamp(v);
            let leafShadow = 1;
            if (dappleAmt > 0.02) {
              const lf = fbm(n1, u * panes[0] * 1.8 + 3.1, v * panes[1] * 1.8 - 1.7, 1, 3);
              leafShadow = 1 - dappleAmt * smooth(0.46, 0.72, lf) * 0.82;
            }
            gVal = barU * barV * throwFade * leafShadow;
          } else if (pattern === 'dapple' || pattern === 'canopy') {
            let env = 1;
            let su = wx / dScale, sv = wy / dScale;
            if (poly) {
              if (!invH && !inside(poly, wx, wy)) continue;
              const [u, v] = projectUV(wx, wy);
              if (invH && (u < 0 || u > 1 || v < 0 || v > 1)) continue;
              if (invH) {
                const cells = Math.max(3, Math.hypot(bw, bh) / dScale);
                su = u * cells;
                sv = v * cells;
              }
              const edgeU = Math.min(u, 1 - u), edgeV = Math.min(v, 1 - v);
              env = invH ? smooth(0, 0.14, Math.min(edgeU, edgeV)) : 1;
            } else if (Array.isArray(base.at) || base.radius !== undefined) {
              const du = (wx - atPt[0]) / rad[0], dv = (wy - atPt[1]) / rad[1];
              env = smooth(1.0, 0.18, Math.hypot(du, dv));
            }
            if (env <= 0.005) continue;
            const f1 = fbm(n1, su, sv, 1, 3);
            const f2 = fbm(n2, su * 1.9 + 5.7, sv * 1.9 - 3.3, 1, 2);
            const density = clamp(Number(base.density ?? 0.48), 0.12, 0.88);
            const thresh = 0.66 - density * 0.34;
            gVal = env * smooth(thresh - 0.08, thresh + 0.12, f1 * 0.64 + f2 * 0.36);
          } else if (pattern === 'rift' || pattern === 'slash' || pattern === 'spot') {
            const pxRel = wx - fromPt[0], pyRel = wy - fromPt[1];
            const along = pxRel * rUx + pyRel * rUy;
            if (along < -w0 * 0.25 || along > rLen * 1.15) continue;
            const t = clamp(along / rLen);
            const perp = Math.abs(-pxRel * rUy + pyRel * rUx);
            const halfW = (w0 + (w1 - w0) * t) * 0.5;
            const crossFade = Math.pow(smooth(1.08, 0.0, perp / Math.max(2, halfW)), 1.65);
            const lenFade = smooth(-0.12, 0.12, along / rLen) * smooth(1.15, 0.30, along / rLen);
            const streak = 0.76 + 0.24 * fbm(n1, along / 90, (-pxRel * rUy + pyRel * rUx) / Math.max(8, halfW * 0.28), 1, 2);
            gVal = crossFade * lenFade * streak;
            if (poly && !inside(poly, wx, wy)) gVal = 0;
          } else {
            // `lantern` / `pool` / `spill`: smooth warm inverse-square-like surface light pool
            const du = (wx - atPt[0]) / rad[0], dv = (wy - atPt[1]) / rad[1];
            const dist = Math.hypot(du, dv);
            if (dist >= 1.08) continue;
            const falloff = Math.pow(clamp(1 - dist / 1.05), 1.65);
            const flicker = 0.88 + 0.12 * fbm(n1, wx / 42, wy / 42, 1, 2);
            gVal = falloff * flicker;
            if (poly && !inside(poly, wx, wy)) gVal = 0;
          }
          rawG[idx] = gVal;
        }
      }

      const G = softPx >= 0.8 ? blurAlpha(rawG, bw, bh, Math.round(softPx), false) : rawG;

      // Step 2: Surface binding (`onto` alpha + silhouette rim wrap + underlying painted relief normals!)
      let ontoMask = null;
      let ontoBlur = null;
      if (ontoCanvases.length) {
        ontoMask = new Float32Array(bw * bh);
        for (const oc of ontoCanvases) {
          const od = oc.getContext('2d').getImageData(bx0, by0, bw, bh).data;
          for (let i = 0; i < ontoMask.length; i++) {
            const a = od[i * 4 + 3] / 255;
            if (a > ontoMask[i]) ontoMask[i] = a;
          }
        }
        ontoBlur = blurAlpha(ontoMask, bw, bh, 4, false);
      }
      const compCanvas = composite ?? layer;
      const compData = compCanvas ? compCanvas.getContext('2d').getImageData(bx0, by0, bw, bh).data : null;
      const airGlow = clamp(Number(base.air ?? 0), 0, 0.5);

      const ovCanvas = canvas(bw, bh);
      const scCanvas = canvas(bw, bh);
      const ovCtx = ovCanvas.getContext('2d');
      const scCtx = scCanvas.getContext('2d');
      const ovImg = ovCtx.createImageData(bw, bh);
      const scImg = scCtx.createImageData(bw, bh);
      const ovD = ovImg.data;
      const scD = scImg.data;

      // Slightly warmer, higher-chroma tint for the `overlay` midtone bounce pass (`明暗境界の彩度帯`)
      const [ch, cs, cl] = rgbToHsl(col[0], col[1], col[2]);
      const bounceRgb = hslToRgb((ch + 0.985) % 1, clamp(cs * 1.28 + 0.14), clamp(cl * 0.82, 0.35, 0.72));
      const hotRgb = mixRgb(col, [255, 253, 246], 0.42);

      const lumAt = (x, y) => {
        if (!compData) return 0.5;
        const cx = clamp(x, 0, bw - 1), cy = clamp(y, 0, bh - 1);
        const o = (cy * bw + cx) * 4;
        return (0.2126 * compData[o] + 0.7152 * compData[o + 1] + 0.0722 * compData[o + 2]) / 255;
      };

      for (let y = 0; y < bh; y++) {
        const wy = by0 + y;
        for (let x = 0; x < bw; x++) {
          const idx = y * bw + x;
          let g = G[idx];
          if (g <= 0.004) continue;
          const wx = bx0 + x;

          // Unit vector pointing FROM surface pixel `(wx, wy)` TOWARD light source
          let toLx, toLy;
          if (lightPt) {
            const dx = lightPt[0] - wx, dy = lightPt[1] - wy;
            const dl = Math.max(1, Math.hypot(dx, dy));
            toLx = dx / dl; toLy = dy / dl;
          } else {
            toLx = -lightDir[0]; toLy = -lightDir[1];
          }

          let surfW = 1.0;
          if (ontoMask) {
            const ma = ontoMask[idx];
            if (ma <= 0.01) {
              if (airGlow <= 0.005) continue;
              surfW = airGlow;
            } else {
              // Outward silhouette normal from smoothed `ontoBlur` -> catches crisp rim & wraps around form toward light!
              const axL = ontoBlur[y * bw + Math.max(0, x - 2)], axR = ontoBlur[y * bw + Math.min(bw - 1, x + 2)];
              const ayU = ontoBlur[Math.max(0, y - 2) * bw + x], ayD = ontoBlur[Math.min(bh - 1, y + 2) * bw + x];
              const nxA = axL - axR, nyA = ayU - ayD;
              const nLen = Math.hypot(nxA, nyA);
              const silFacing = nLen > 0.025 ? (nxA * toLx + nyA * toLy) / nLen : 0.25;
              const edgeBand = clamp(1 - ontoBlur[idx] * 0.85, 0.15, 1.0);
              const wrapBoost = smooth(-0.25, 0.65, silFacing) * (0.48 + 0.85 * edgeBand * wrap);
              surfW = ma * clamp(0.28 + wrapBoost, 0.18, 1.35);
            }
          } else if (compData && !poly) {
            // Unbound `lantern`/`rift` pool: hug opaque painted surfaces & dampen over flat empty sky/void
            const ca = compData[idx * 4 + 3] / 255;
            surfW = Math.max(airGlow, ca);
          }

          // Screen-space painted relief normal (`∂L/∂x, ∂L/∂y`) so stone tops, arch voussoirs, folds & ripples catch grazing light!
          if (compData && reliefAmt > 0.02) {
            const l0 = lumAt(x, y);
            const lxGrad = lumAt(x - 2, y) - lumAt(x + 2, y);
            const lyGrad = lumAt(x, y - 2) - lumAt(x, y + 2);
            const gMag = Math.hypot(lxGrad, lyGrad);
            if (gMag > 0.012) {
              const reliefDot = (lxGrad * toLx + lyGrad * toLy) / gMag;
              const reliefMod = 1 + reliefDot * Math.min(1, gMag * 6.5) * 0.52 * reliefAmt;
              surfW *= clamp(reliefMod, 0.38, 1.48);
            }
            // Protect deep ambient occlusion crevices from washing out milky
            if (l0 < 0.07) surfW *= 0.45 + 0.55 * (l0 / 0.07);
          }

          const k = clamp(g * surfW * strength, 0, 1.25);
          if (k <= 0.004) continue;
          const o = idx * 4;
          ovD[o] = bounceRgb[0];
          ovD[o + 1] = bounceRgb[1];
          ovD[o + 2] = bounceRgb[2];
          ovD[o + 3] = Math.round(clamp(k * 0.58) * 255);

          const hotMix = smooth(0.45, 1.05, k);
          const sr = col[0] + (hotRgb[0] - col[0]) * hotMix;
          const sg = col[1] + (hotRgb[1] - col[1]) * hotMix;
          const sb = col[2] + (hotRgb[2] - col[2]) * hotMix;
          scD[o] = Math.round(sr);
          scD[o + 1] = Math.round(sg);
          scD[o + 2] = Math.round(sb);
          scD[o + 3] = Math.round(clamp(k * 0.72) * 255);
        }
      }
      ovCtx.putImageData(ovImg, 0, 0);
      scCtx.putImageData(scImg, 0, 0);

      const cx = layer.getContext('2d');
      cx.save();
      if (Array.isArray(base.clip) && base.clip.length >= 3) clipTo(cx, base.clip);
      if (base.blend) {
        cx.globalCompositeOperation = BLENDS_IN[base.blend] ?? base.blend;
        cx.drawImage(scCanvas, bx0, by0);
      } else {
        cx.globalCompositeOperation = 'overlay';
        cx.drawImage(ovCanvas, bx0, by0);
        cx.globalCompositeOperation = 'screen';
        cx.drawImage(scCanvas, bx0, by0);
      }
      cx.restore();
    }

    const land = typeof createLandscape === 'function' ? createLandscape(ctx) : {};
    return { rays, billow, cloud, projectLight, knife, smudge, mist, beam, water, foliage, ...land, glaze, motes, dabs, dropShadow };
  }
