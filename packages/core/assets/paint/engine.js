// Favilla paint engine — Studio facade, document render loop, optical telemetry & auto-loupe sampler.
  // Grid buckets only accelerate neighbour lookup; all candidates have continuous coordinates.
  function scatterInstances(region, opts, seed, inside) {
    let left, top, width, height, area, polygon;
    if (region.length === 4 && region.every(Number.isFinite)) {
      [left, top, width, height] = region;
      area = width * height;
    } else {
      if (region.length < 3 || !region.every(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))) return [];
      polygon = region;
      let right = -Infinity, bottom = -Infinity;
      left = top = Infinity;
      area = 0;
      for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [x, y] = polygon[i];
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
        area += polygon[j][0] * y - polygon[j][1] * x;
      }
      area = Math.abs(area) / 2; width = right - left; height = bottom - top;
    }
    const count = Math.floor(clamp(opts.count ?? 36, 0, 2000));
    if (!count || !(area > 0 && width > 0 && height > 0)) return [];
    const random = rng(opts.seed ?? seed);
    const far = Math.max(0, opts.farScale ?? 0.25), near = Math.max(0, opts.nearScale ?? 1);
    const power = Math.max(0, opts.depthPower ?? 1.35);
    const perspective = opts.horizonY != null || opts.perspective !== false;
    const bias = 1 + clamp(opts.densityBias ?? (perspective ? 0.55 : 0), -0.9, 8);
    const horizon = opts.horizonY ?? top, range = Math.max(1, top + height - horizon);
    const minDist = Math.max(0, opts.minDist ?? Math.sqrt(area / count) * 0.68);
    const cell = Math.max(minDist * Math.max(far, near), Math.max(width, height) / 1e6);
    const stride = Math.ceil(width / cell) + 3, grid = new Map(), items = [];
    const gust = opts.wind ? noise2((opts.seed ?? seed) ^ 0x58ab) : null;
    // Bound the search for saturated regions instead of relaxing the requested separation.
    candidate: for (let attempt = 0; attempt < count * 64 && items.length < count; attempt++) {
      const u = random(), v = random() ** bias, x = left + u * width, y = top + v * height;
      if (polygon && !inside(polygon, x, y)) continue;
      for (const a of opts.avoid ?? []) {
        if (a.length === 3 && (x-a[0])**2 + (y-a[1])**2 <= a[2]**2) continue candidate;
        if (a.length === 4 && x >= a[0] && y >= a[1] && x <= a[0]+a[2] && y <= a[1]+a[3]) continue candidate;
      }
      const depth = perspective ? clamp((y-horizon)/range, opts.horizonY == null ? 0.25 : 0.04, 1) : 1;
      const scale = far + (near-far) * depth**power;
      const gx = Math.floor(u*width/cell), gy = Math.floor(v*height/cell), key = gy*stride + gx;
      if (minDist > 0) for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const neighbours = grid.get(key + j*stride + i);
        if (!neighbours) continue;
        for (const p of neighbours) {
          const distance = minDist * Math.max(scale, p.scale);
          if ((x-p.x)**2 + (y-p.y)**2 < distance*distance) continue candidate;
        }
      }
      const w = typeof opts.wind === 'function' ? opts.wind(x,y) : opts.wind;
      const amplitude = gust ? 0.75 + 0.5 * gust(x*0.012, y*0.012) : 1;
      const wx = (w?.[0] ?? 0)*amplitude, wy = (w?.[1] ?? 0)*amplitude;
      const lean = Math.atan2(wx, 1 + Math.abs(wy)), angle = wx || wy ? Math.atan2(wy, wx) : 0;
      const item = { x, y, scale, depth, fog: 1-depth, lean, angle, u, v, wind: [wx,wy], rand: random() };
      items.push(item);
      if (minDist > 0) {
        const bucket = grid.get(key);
        if (bucket) bucket.push(item); else grid.set(key, [item]);
      }
    }
    return opts.sortY === false ? items : items.sort((a,b) => a.y - b.y);
  }

  // Resolve occlusion at relief resolution, then shade the original pigment and preserve its alpha.
  function light3d(ctx, relief, opts = {}) {
    const { rw, rh, nx, ny, nz, depth, coverage, roughness } = relief.init({ scale: opts.scale });
    const W = ctx.canvas.width, H = ctx.canvas.height;
    if (!coverage.some(v => v > 0)) return { coverageFraction: 0, meanAo: 0, litPixels: 0 };
    const directions = { 'upper-left': -135, 'top-left': -135, 'upper-right': -45, 'top-right': -45, top: -90, left: 180, right: 0 };
    const az = (typeof opts.azimuth === 'number' ? opts.azimuth : directions[opts.azimuth] ?? -135) * Math.PI / 180;
    const alt = clamp(opts.altitude ?? 38, 5, 88) * Math.PI / 180;
    const ux = Math.cos(az), uy = Math.sin(az), lx = ux * Math.cos(alt), ly = uy * Math.cos(alt), lz = Math.sin(alt);
    const halfLen = Math.hypot(lx, ly, lz + 1);
    function lamp(raw, color, intensity) {
      return { rgb: parseColor(raw?.color ?? (typeof raw === 'string' ? raw : color)),
        power: Math.max(0, raw?.intensity ?? (typeof raw === 'number' ? raw : intensity)) };
    }
    const key = lamp(opts.key, '#fff2d6', opts.keyIntensity ?? 0.42);
    const bounce = lamp(opts.bounce ?? opts.fill, '#6e8bb8', opts.bounceIntensity ?? opts.fillIntensity ?? 0.18);
    const rim = lamp(opts.rim, '#fff7e8', opts.rimIntensity ?? 0.30), power = Math.max(0, opts.rim?.power ?? opts.rimPower ?? 2.5);
    const ao = clamp(opts.ao ?? 0.34), radius = Math.max(0, opts.aoRadius ?? 8);
    const shadow = clamp(opts.shadow ?? 0.22), sss = clamp(opts.sss ?? 0.12), spec = clamp(opts.specular ?? 0.16);
    const occlusion = new Float32Array(rw * rh), shade = new Float32Array(rw * rh);
    const unitZ = Math.max(rw, rh) / 4, tanAlt = Math.tan(alt);
    const horizons = Array.from({ length: 8 }, (_, k) => {
      const dx = Math.cos(k * Math.PI / 4), dy = Math.sin(k * Math.PI / 4);
      return [0.33, 0.67, 1].map(f => {
        const x = Math.round(dx * radius * f), y = Math.round(dy * radius * f), d = Math.hypot(x, y) || 1;
        return [x, y, unitZ / d, x / d, y / d];
      });
    });
    const ray = Array.from({ length: 8 }, (_, k) => {
      const t = (k + 1) * (1 + k * 0.35);
      return [Math.round(t * ux), Math.round(t * uy), t * tanAlt + 0.5];
    });
    for (let y = 0, i = 0; (ao || shadow) && y < rh; y++) for (let x = 0; x < rw; x++, i++) {
      if (!coverage[i]) continue;
      if (ao && radius) for (const samples of horizons) {
        let horizon = 0;
        for (const [dx, dy, scale, ex, ey] of samples) {
          if (x + dx < 0 || x + dx >= rw || y + dy < 0 || y + dy >= rh) continue;
          const j = i + dy * rw + dx;
          if (!coverage[j]) continue;
          // Remove this surface's own tangent slope: a tilted plane cannot occlude itself.
          const tangent = -(nx[i] * ex + ny[i] * ey) / Math.max(0.2, nz[i]);
          const rise = Math.max(0, (depth[j] - depth[i]) * scale - tangent);
          const valley = Math.max(0, (nx[i] - nx[j]) * ex + (ny[i] - ny[j]) * ey);
          horizon = Math.max(horizon, coverage[j] * clamp(rise / (1 + rise) + valley * 0.4));
        }
        occlusion[i] += horizon * ao / 8;
      }
      if (shadow) for (const [dx, dy, rise] of ray) {
        if (x + dx < 0 || x + dx >= rw || y + dy < 0 || y + dy >= rh) break;
        const j = i + dy * rw + dx;
        shade[i] = Math.max(shade[i], shadow * coverage[j] * clamp((depth[j] - depth[i]) * unitZ - rise));
      }
    }
    const img = ctx.getImageData(0, 0, W, H), data = img.data;
    let litPixels = 0, totalAo = 0, i0, i1, j0, j1, w0, w1, w2, w3;
    const sample = f => w0*f[i0] + w1*f[i1] + w2*f[j0] + w3*f[j1];
    const active = key.power || bounce.power || rim.power || ao || shadow || sss || spec;
    for (let y = 0; y < H; y++) {
      const v = clamp((y + 0.5) * rh / H - 0.5, 0, rh - 1), row = Math.floor(v);
      const top = row * rw, bottom = Math.min(rh - 1, row + 1) * rw;
      const fy = v - row;
      for (let x = 0; x < W; x++) {
        const p = (y * W + x) * 4;
        if (!data[p + 3]) continue;
        const u = clamp((x + 0.5) * rw / W - 0.5, 0, rw - 1), col = Math.floor(u), next = Math.min(rw - 1, col + 1);
        const fx = u - col;
        i0 = top + col; i1 = top + next; j0 = bottom + col; j1 = bottom + next;
        // Empty neighbours do not contribute a fictitious front-facing normal at the silhouette.
        w0 = (1-fy)*(1-fx)*coverage[i0]; w1 = (1-fy)*fx*coverage[i1];
        w2 = fy*(1-fx)*coverage[j0]; w3 = fy*fx*coverage[j1];
        const cov = w0 + w1 + w2 + w3;
        if (cov <= 0.01) continue;
        litPixels++;
        if (!active) continue;
        w0 /= cov; w1 /= cov; w2 /= cov; w3 /= cov;
        let a = sample(nx), b = sample(ny), c = sample(nz);
        const inv = 1 / (Math.hypot(a, b, c) || 1);
        a *= inv; b *= inv; c *= inv;
        const nl = a * lx + b * ly + c * lz, nh = clamp((nl + c) / halfLen), smoothness = (1 - sample(roughness)) ** 2;
        const occ = sample(occlusion), cast = sample(shade), visibility = (1 - occ) * (1 - cast);
        totalAo += occ;
        const diffuse = key.power * Math.max(0, nl) * visibility;
        const fill = bounce.power * clamp(0.35 - 0.5 * nl + 0.3 * c) * (1 - occ);
        const edge = rim.power * (1 - clamp(c)) ** power * clamp(0.52 - 0.48 * (a * ux + b * uy));
        const glint = nl > 0 ? spec * smoothness * nh ** (8 + 88 * smoothness) * visibility : 0;
        const warm = sss * Math.max(0, 1 - 4 * Math.abs(nl)) ** 2 * (1 - cast);
        const luma = (0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2]) / 255;
        // Deep ink absorbs incident light, including the otherwise additive rim and glint.
        const mix = cov * smooth(0.015, 0.24, luma);
        for (let c = 0; c < 3; c++) {
          const base = data[p + c], gain = (key.rgb[c] * diffuse + bounce.rgb[c] * fill) / 255;
          const delta = base * (gain + visibility - 1) + rim.rgb[c] * edge + key.rgb[c] * glint + (c === 0 ? 150 : c === 1 ? 58 : 22) * warm;
          data[p + c] = clamp(base + mix * delta, 0, 255);
        }
      }
    }
    if (active && litPixels) ctx.putImageData(img, 0, 0);
    return { coverageFraction: litPixels / (W * H), meanAo: litPixels ? totalAo / litPixels : 0, litPixels };
  }

  // A declarative fill and a later script on the same layer must see the same surface.
  const layerReliefs = new WeakMap();
  function reliefOf(layer) {
    let field = layerReliefs.get(layer);
    if (!field || field.W !== layer.width || field.H !== layer.height) {
      field = createRelief(layer.width, layer.height); layerReliefs.set(layer, field);
    }
    return field;
  }
  function makeStudio(targetCanvas, p, done, out, docSeed, notes, onSubLayer, faceBoxes = null, layerTrace = null, pixelCfg = null, pinCtx = null) {
    const W = targetCanvas.width, H = targetCanvas.height;
    const env = { W, H, seed: docSeed };
    const figs = typeof createFigures === 'function' ? createFigures(env) : null;
    const creatures = typeof createCreatures === 'function' ? createCreatures(env) : null;
    const rigStore = pinCtx?.rigStore ?? new Map();
    let rigs;
    const getRigs = () => typeof createRigs === 'function' ? rigs ??= createRigs({ W, H, seed: docSeed, heads: figs.heads, figs, rigStore, anatomyAlerts: pinCtx?.anatomyAlerts ?? [] }) : null;
    const measureAnatomy = (key, n) => {
      if (pinCtx?.measures && Number.isFinite(n)) pinCtx.measures[key] = Math.max(pinCtx.measures[key] || 0, n);
    };
    const rawCtx = targetCanvas.getContext('2d');
    if (pixelCfg && pixelCfg.enabled) rawCtx.imageSmoothingEnabled = false;
    let pxInst = null;
    const ensurePixel = (opts = null) => {
      if (typeof createPixelStudio !== 'function') return null;
      if (!pxInst) {
        pxInst = createPixelStudio(targetCanvas, {
          tile: Boolean(pixelCfg?.tile),
          seed: docSeed,
          palette: pixelCfg?.palette,
          lockPalette: pixelCfg?.lockPalette,
          sheetSink: pixelCfg?.sheetSink,
          backdrop: out ?? targetCanvas,
          ...(opts && typeof opts === 'object' ? opts : {}),
        });
        _autoFlush.push(() => pxInst && pxInst.flush());
      } else if (opts && typeof opts === 'object') {
        if (opts.palette !== undefined) pxInst.setPalette(opts.palette, opts.lockPalette !== false);
        if (opts.mirror !== undefined) pxInst.mirror(opts.mirror);
      }
      return pxInst;
    };
    const markAtmo = () => { if (layerTrace) layerTrace.atmoOps++; };
    const markSolid = () => { if (layerTrace) layerTrace.solidOps++; };
    const pushSubjectBox = (res) => {
      if (!layerTrace || !Array.isArray(layerTrace.subjects) || !res || typeof res !== 'object') return res;
      const b = res.box ?? res.bounds;
      if (Array.isArray(b) && b.length === 4 && b[2] >= 8 && b[3] >= 8) {
        layerTrace.subjects.push([Math.round(b[0]), Math.round(b[1]), Math.round(b[3] ? b[2] : 8), Math.round(b[3])]);
      }
      return res;
    };
    const normPinPt = (pt) => {
      if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
        return [+Number(pt[0]).toFixed(1), +Number(pt[1]).toFixed(1)];
      }
      if (pt && typeof pt === 'object' && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        return [+Number(pt.x).toFixed(1), +Number(pt.y).toFixed(1)];
      }
      return null;
    };
    const recordPin = (key, pt) => {
      if (!pinCtx || !key) return null;
      const norm = normPinPt(pt);
      if (!norm) return null;
      const k = String(key);
      pinCtx.store.set(k, norm);
      if (pinCtx.layerPins) pinCtx.layerPins[k] = norm;
      return norm;
    };
    const recordAutoPins = (prefix, entries) => {
      if (!pinCtx || !entries) return;
      const pfx = String(prefix || pinCtx.layerName || 'subj').replace(/\s+/g, '_');
      for (const [k, v] of Object.entries(entries)) {
        if (v) recordPin(`${pfx}.${k}`, v);
      }
    };
    const rnd = rng((docSeed * 747796405 + 2891336453) >>> 0);
    const n2 = noise2(docSeed * 31 + 7);
    const _autoFlush = [];
    let flushing = false;
    const flush3d = () => {
      if (flushing || !_autoFlush.length) return;
      flushing = true;
      try {
        for (const f of _autoFlush) f();
      } finally {
        flushing = false;
      }
    };
    const CTX_FLUSH_METHODS = new Set(['fill', 'stroke', 'fillRect', 'strokeRect', 'clearRect', 'drawImage', 'fillText', 'strokeText', 'putImageData', 'getImageData']);
    const ctx = new Proxy(rawCtx, {
      get(target, prop) {
        const val = target[prop];
        if (typeof val === 'function') {
          if (CTX_FLUSH_METHODS.has(prop)) {
            return (...args) => {
              flush3d();
              return val.apply(target, args);
            };
          }
          return val.bind(target);
        }
        return val;
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    });
    const relief = reliefOf(targetCanvas);
    const forms = createMannequins({ ...env, relief, inkRibbon, rigStore, anatomyAlerts: pinCtx?.anatomyAlerts ?? [], recordPin, recordAutoPins, measureAnatomy, rawCtx, ctx });
    const rawFill = (polyOrPath, opts = {}) => {
      let region = polyOrPath;
      let contours;
      if (typeof polyOrPath === 'string') {
        const subs = pathPoints(polyOrPath);
        region = subs[0] ?? [];
        if (subs.length > 1) contours = subs;
      } else if (Array.isArray(polyOrPath) && polyOrPath.length >= 4 && polyOrPath.length <= 5 && typeof polyOrPath[0] === 'number' && Number.isFinite(polyOrPath[0])) {
        region = shapePolygon({ rect: polyOrPath }) ?? [];
      } else if (polyOrPath && !Array.isArray(polyOrPath) && typeof polyOrPath === 'object') {
        const sh = shapePolygon(polyOrPath);
        if (sh) {
          region = sh;
        } else if (typeof polyOrPath.path === 'string') {
          const subs = pathPoints(polyOrPath.path);
          region = subs[0] ?? [];
          if (subs.length > 1) contours = subs;
        } else region = polyOrPath.region ?? polyOrPath.points ?? [];
      } else if (!polyOrPath) {
        const sh = shapePolygon(opts);
        if (sh) region = sh;
      }
      const washObj = opts.wash && typeof opts.wash === 'object' ? opts.wash : null;
      const mergedOpts = washObj ? { ...washObj, ...opts, grad: washObj } : opts;
      p.fill(targetCanvas, { fill: 'flat', rough: mergedOpts.rough ?? 0, ...mergedOpts, region, ...(contours ? { contours } : {}), blend: BLENDS[mergedOpts.blend] ?? mergedOpts.blend }, relief);
    };

    const studio = {
      W,
      H,
      seed: docSeed,
      canvas: targetCanvas,
      ctx,
      relief,
      light3d: (opts = {}) => { flush3d(); return light3d(opts.ctx ?? rawCtx, relief, opts); },
      material: (target, kind, opts = {}) => {
        markSolid(); flush3d();
        if (typeof target === 'string' && target !== 'layer') {
          opts = kind ?? {}; kind = target; target = null;
        }
        return p.paintMaterial(rawCtx, relief, W, H, docSeed, target, kind, opts);
      },
      _rawCtx: rawCtx,
      _bgOut: out,
      _autoFlush,
      _faceBoxes: faceBoxes,
      flush: () => flush3d(),
      _rawFill: rawFill,
      rand: (a = 0, b = 1) => a + rnd() * (b - a),
      noise: (x, y) => n2(x, y),
      fbm: (x, y, oct = 4, cell = 1) => fbm(n2, x, y, cell, oct),
      color: (c, a = 1) => rgbCss(parseColor(c), a),
      mix: (c1, c2, t) => rgbCss(mixRgb(parseColor(c1), parseColor(c2), clamp(t))),
      pigment: (c1, c2, t = 0.5) => rgbCss(mixPigmentRgb(parseColor(c1), parseColor(c2), clamp(t))),
      mixPigment: (c1, c2, t = 0.5) => rgbCss(mixPigmentRgb(parseColor(c1), parseColor(c2), clamp(t))),
      pin: (name, pt) => {
        if (!name) return null;
        if (pt !== undefined) return recordPin(name, pt);
        if (!pinCtx) return null;
        const k = String(name);
        if (pinCtx.store.has(k)) {
          const v = pinCtx.store.get(k);
          return [v[0], v[1]];
        }
        const suffix = `.${k}`;
        let matched = null;
        for (const [entryKey, entryVal] of pinCtx.store.entries()) {
          if (entryKey.endsWith(suffix)) matched = entryVal;
        }
        return matched ? [matched[0], matched[1]] : null;
      },
      at: (name) => studio.pin(name),
      get pins() {
        if (!pinCtx) return {};
        const obj = {};
        for (const [k, v] of pinCtx.store.entries()) obj[k] = [v[0], v[1]];
        return obj;
      },
      stroke: (pts, opts = {}) => {
        flush3d();
        let it;
        if (typeof pts === 'string') it = { ...opts, path: pts, points: polyOf(pts) };
        else if (pts && !Array.isArray(pts) && typeof pts === 'object') {
          const sh = shapePolygon(pts);
          it = { ...opts, ...pts, points: sh ?? (typeof pts.path === 'string' ? polyOf(pts.path) : pts.points) };
        } else it = { ...opts, points: pts };
        if (it.brush === 'knife') p.knife(targetCanvas, it);
        else {
          const isRuled = it.smooth === false || it.curve === false || (Array.isArray(it.points) && it.points.length === 2);
          p.stroke(targetCanvas, {
            brush: 'ink',
            ...(isRuled ? { tremor: 0.05, wobble: 0.02 } : {}),
            ...it,
            blend: BLENDS[it.blend] ?? it.blend,
          }, out);
        }
      },
      knife: (pts, opts = {}) => { markSolid(); flush3d(); p.knife(targetCanvas, typeof pts === 'string' ? { ...opts, points: polyOf(pts) } : { ...opts, points: pts }); },
      smudge: (pts, opts = {}) => { flush3d(); p.smudge(targetCanvas, typeof pts === 'string' ? { ...opts, points: polyOf(pts) } : { ...opts, points: pts }); },
      fill: (polyOrPath, opts = {}, extra = {}) => {
        if (typeof opts === 'string' || Array.isArray(opts)) opts = { ...extra, color: opts };
        if (opts && opts.wash) markAtmo();
        else markSolid();
        flush3d();
        rawFill(polyOrPath, { _studio: true, ...(opts || {}) });
      },
      wash: (polyOrOpts = {}, maybeOpts = {}) => {
        markAtmo();
        flush3d();
        const fullRect = [[0, 0], [targetCanvas.width, 0], [targetCanvas.width, targetCanvas.height], [0, targetCanvas.height]];
        if (Array.isArray(polyOrOpts) || typeof polyOrOpts === 'string') {
          rawFill(polyOrOpts, { wash: maybeOpts });
        } else {
          rawFill(polyOrOpts.region ?? fullRect, { wash: polyOrOpts });
        }
      },
      grad: (polyOrOpts = {}, maybeOpts = {}) => studio.wash(polyOrOpts, maybeOpts),
      dabs: (regionOrSpec, opts = {}) => {
        markSolid();
        flush3d();
        let spec;
        if (typeof regionOrSpec === 'string') spec = { ...opts, path: regionOrSpec };
        else if (Array.isArray(regionOrSpec) && regionOrSpec.length >= 3 && Array.isArray(regionOrSpec[0])) spec = { ...opts, region: regionOrSpec };
        else if (Array.isArray(regionOrSpec) && regionOrSpec.length >= 4 && regionOrSpec.length <= 5 && typeof regionOrSpec[0] === 'number') {
          spec = { ...opts, region: shapePolygon({ rect: regionOrSpec }) ?? [] };
        } else if (regionOrSpec && typeof regionOrSpec === 'object') {
          const sh = shapePolygon(regionOrSpec);
          spec = sh ? { ...opts, ...regionOrSpec, region: sh } : { ...opts, ...regionOrSpec };
        } else spec = opts;
        p.dabs(targetCanvas, spec);
      },
      shadow: (polyOrPath, opts = {}) => {
        flush3d();
        let spec;
        if (typeof polyOrPath === 'string') spec = { ...opts, path: polyOrPath };
        else if (Array.isArray(polyOrPath) && polyOrPath.length >= 3 && Array.isArray(polyOrPath[0])) spec = { ...opts, region: polyOrPath };
        else if (polyOrPath && typeof polyOrPath === 'object') spec = { ...opts, ...polyOrPath };
        else spec = opts;
        p.dropShadow(targetCanvas, spec);
      },
      hatch: (polyOrPath, opts = {}) => {
        flush3d();
        let region = polyOrPath;
        if (typeof polyOrPath === 'string') region = polyOf(polyOrPath);
        else if (polyOrPath && !Array.isArray(polyOrPath) && typeof polyOrPath === 'object') region = shapePolygon(polyOrPath) ?? polyOrPath.region ?? [];
        p.fill(targetCanvas, {
          fill: opts.cross ? 'crosshatch' : 'hatch',
          brush: opts.brush ?? 'pen',
          size: opts.size ?? 1.4,
          spacing: opts.spacing ?? 7,
          angle: opts.rain ? 88 : (opts.angle ?? 45),
          opacity: opts.opacity ?? 0.35,
          ...opts,
          region,
          blend: BLENDS[opts.blend] ?? opts.blend,
        });
      },
      billow: (opts = {}) => { markAtmo(); flush3d(); p.billow(targetCanvas, opts); },
      cloud: (regionOrOpts = {}, opts = {}) => {
        markAtmo();
        flush3d();
        let spec;
        if (typeof regionOrOpts === 'string') spec = { ...opts, path: regionOrOpts };
        else if (Array.isArray(regionOrOpts) && regionOrOpts.length >= 3 && Array.isArray(regionOrOpts[0])) spec = { ...opts, region: regionOrOpts };
        else if (regionOrOpts && typeof regionOrOpts === 'object') spec = { ...opts, ...regionOrOpts };
        else spec = opts;
        p.cloud(targetCanvas, spec);
      },
      projectLight: (regionOrOpts = {}, opts = {}) => {
        flush3d();
        let spec;
        if (typeof regionOrOpts === 'string') spec = { ...opts, path: regionOrOpts };
        else if (Array.isArray(regionOrOpts) && regionOrOpts.length >= 3 && Array.isArray(regionOrOpts[0])) spec = { ...opts, quad: regionOrOpts, region: regionOrOpts };
        else if (regionOrOpts && typeof regionOrOpts === 'object') spec = { ...opts, ...regionOrOpts };
        else spec = opts;
        p.projectLight(targetCanvas, spec, done, out ?? targetCanvas);
      },
      dapple: (regionOrOpts = {}, opts = {}) => {
        flush3d();
        if (typeof regionOrOpts === 'string' || (Array.isArray(regionOrOpts) && regionOrOpts.length >= 3 && Array.isArray(regionOrOpts[0]))) {
          studio.projectLight(regionOrOpts, { pattern: 'dapple', ...opts });
        } else {
          studio.projectLight({ pattern: 'dapple', ...(regionOrOpts || {}), ...opts });
        }
      },
      castLight: (regionOrOpts = {}, opts = {}) => studio.projectLight(regionOrOpts, opts),
      rain: (opts = {}) => { markAtmo(); flush3d(); p.rain(targetCanvas, opts); },
      mist: (opts = {}) => { markAtmo(); flush3d(); p.mist(targetCanvas, opts); },
      beam: (opts = {}) => { markAtmo(); flush3d(); p.beam(targetCanvas, opts); },
      water: (opts = {}) => { markAtmo(); flush3d(); p.water(targetCanvas, opts, out ?? targetCanvas); },
      foliage: (opts = {}) => { markSolid(); flush3d(); p.foliage(targetCanvas, opts, relief); },
      ridge: (ptsOrOpts = {}, opts = {}) => {
        markSolid();
        flush3d();
        const spec = Array.isArray(ptsOrOpts) ? { ...opts, profile: ptsOrOpts } : { ...(ptsOrOpts || {}), ...opts };
        p.ridge(targetCanvas, spec, relief);
      },
      cliff: (ptsOrOpts = {}, opts = {}) => studio.ridge(ptsOrOpts, opts),
      meadow: (regionOrOpts = {}, opts = {}) => {
        markSolid();
        flush3d();
        let spec;
        if (typeof regionOrOpts === 'string') spec = { ...opts, path: regionOrOpts };
        else if (Array.isArray(regionOrOpts) && regionOrOpts.length >= 3 && Array.isArray(regionOrOpts[0])) spec = { ...opts, region: regionOrOpts };
        else spec = { ...(regionOrOpts || {}), ...opts };
        p.meadow(targetCanvas, spec);
      },
      glaze: (opts = {}) => { markAtmo(); flush3d(); p.glaze(targetCanvas, opts); },
      motes: (opts = {}) => { markAtmo(); flush3d(); p.motes(targetCanvas, opts); },
      // V9 organic living-form primitives (characters, animals, hair/fur/feathers, eyes & pure-math proportion solvers)
      organic: (pts, opts = {}) => { markSolid(); flush3d(); return p.org.organic(targetCanvas, pts, opts); },
      ink: (pts, opts = {}) => {
        markSolid(); flush3d();
        if (typeof opts === 'string') opts = { color: opts };
        // Keep pigment tracing and the original sketch nib available for scripts that request them.
        if (!opts.broken && !opts.dry && opts.minWidthRatio == null &&
          ['role','colorTrace','autoTrace','traceColor','accents','lightFade','gapLit','sketch','tooth','weightVar','taperStart','taperEnd','sharp','tension','step'].some(k => opts[k] != null))
          return p.org.ink(targetCanvas, pts, opts);
        return inkRibbon(rawCtx, pts, { seed: docSeed, ...opts });
      },
      tube: (spine, opts = {}) => { markSolid(); flush3d(); return p.org.tube(targetCanvas, spine, opts); },
      limb: (from, to = {}, opts = {}) => {
        markSolid(); flush3d();
        if (!Array.isArray(to) || Array.isArray(from[0])) return p.org.tube(targetCanvas, from, to);
        const res = getRigs().limb(studio, from, to, opts);
        recordAutoPins(opts.id ?? 'limb', { from, to });
        return pushSubjectBox(res);
      },
      shoe: (ankle, opts = {}) => {
        markSolid(); flush3d();
        const res = getRigs().shoe(studio, ankle, opts);
        recordAutoPins(opts.id ?? 'shoe', { ankle, toe: res.toe });
        return pushSubjectBox(res);
      },
      skirt: (opts = {}) => {
        markSolid(); flush3d();
        const res = getRigs().skirt(studio, opts);
        recordAutoPins(opts.id ?? 'skirt', { waist: res.waist, pelvis: res.pelvis });
        return pushSubjectBox(res);
      },
      mannequin: (...args) => pushSubjectBox(forms.mannequin(...args)),
      sweep: (...args) => { markSolid(); return forms.sweep(...args); },
      drape: (spec) => { markSolid(); return forms.drape(spec); },
      rig: (idOrOpts, maybeOpts) => {
        markSolid(); flush3d();
        const r = getRigs().rig(studio, idOrOpts, maybeOpts);
        recordAutoPins(r.id, r.joints);
        measureAnatomy('head', r.headHeight);
        return pushSubjectBox(r);
      },
      clip: (shape, fn, opts = {}) => {
        markSolid();
        flush3d();
        return p.org.clip(targetCanvas, shape, fn, opts, (workCanvas) => makeStudio(workCanvas, p, done, out, docSeed, notes, onSubLayer, faceBoxes, layerTrace, null, pinCtx));
      },
      sculpt: (parts, fn, opts = {}) => {
        markSolid();
        flush3d();
        let partList = parts;
        let innerFn = typeof fn === 'function' ? fn : (typeof opts === 'function' ? opts : null);
        let sOpts = (fn && typeof fn === 'object' && !Array.isArray(fn)) ? fn : (opts && typeof opts === 'object' ? opts : {});
        if (parts && !Array.isArray(parts) && typeof parts === 'object' && Array.isArray(parts.parts)) {
          sOpts = { ...parts, ...sOpts };
          partList = parts.parts;
        }
        const normParts = (Array.isArray(partList) ? partList : [partList]).filter(Boolean).map((pt) => {
          if (pt.lobe && !pt.ellipse) return { ...pt, ellipse: pt.lobe };
          if (pt.poly && !pt.points) return { ...pt, points: pt.poly };
          return pt;
        });
        const mergedOpts = {
          ...sOpts,
          outline: sOpts.outline ?? sOpts.ink,
          to: sOpts.to ?? (sOpts.color !== undefined && sOpts.formShade === false ? sOpts.shadow : undefined),
        };
        const res = p.org.sculpt(targetCanvas, normParts, (cs, ctx, info) => {
          if (normParts.some((pt) => pt.color)) {
            for (const pt of normParts) {
              if (!pt.color) continue;
              if (pt.ellipse) cs.fill({ ellipse: pt.ellipse }, { color: pt.color, rough: 0 });
              else if (pt.circle) cs.fill({ circle: pt.circle }, { color: pt.color, rough: 0 });
              else if (pt.tube) cs.tube(pt.tube, { color: pt.color, ...(pt.opts || {}) });
              else if (pt.points || pt.organic) cs.fill(pt.points ?? pt.organic, { color: pt.color, rough: 0 });
            }
          }
          if (innerFn) innerFn(cs, ctx, info);
        }, mergedOpts, (workCanvas) => makeStudio(workCanvas, p, done, out, docSeed, notes, onSubLayer, faceBoxes, layerTrace, null, pinCtx));
        return res;
      },
      curtain: (mass, notches, fn, opts = {}) => {
        flush3d();
        // Support shorthand object form: s.curtain({ crown, whorl, left, right, tips: [[x,y,depth],...], color, shadow, shadow2, ink }, fn)
        if (mass && !Array.isArray(mass) && typeof mass === 'object' && Array.isArray(mass.tips)) {
          const cfg = mass;
          const innerFn = typeof notches === 'function' ? notches : (typeof fn === 'function' ? fn : null);
          const cr = cfg.crown ?? [0, 0];
          const lf = cfg.left ?? [cr[0] - 20, cr[1] + 20];
          const rt = cfg.right ?? [cr[0] + 20, cr[1] + 20];
          const whorl = cfg.whorl ?? [cr[0], cr[1] + 4];
          const tips = cfg.tips;
          const tipY = tips.reduce((s, t) => s + Number(t[1] ?? lf[1]), 0) / Math.max(1, tips.length);
          // Smooth elliptical dome arch from `lf` -> `cr` -> `rt` (never boxy helmet corners!)
          const domeArc = [];
          const arcSteps = 12;
          for (let ai = 0; ai <= arcSteps; ai++) {
            const u = -1 + (ai / arcSteps) * 2; // -1 at left temple, 0 at crown, +1 at right temple
            const arch = Math.sqrt(Math.max(0, 1 - u * u * 0.94));
            const sidePt = u < 0 ? lf : rt;
            const ax = cr[0] + (sidePt[0] - cr[0]) * Math.abs(u);
            const ay = sidePt[1] + (cr[1] - sidePt[1]) * arch;
            domeArc.push([ax, ay]);
          }
          const env = domeArc.concat([
            [rt[0], Math.max(rt[1], tipY + 6)],
            [(lf[0] + rt[0]) * 0.5, Math.max(lf[1], rt[1], tipY + 10)],
            [lf[0], Math.max(lf[1], tipY + 6)],
          ]);
          const spanW = Math.max(12, Math.abs(rt[0] - lf[0]));
          const builtNotches = tips.map((t, idx) => {
            const tx = Number(t[0]), ty = Number(t[1]), depth = Math.max(6, Number(t[2] ?? 12));
            const ux = whorl[0] - tx, uy = whorl[1] - ty;
            const ul = Math.hypot(ux, uy) || 1;
            return {
              from: [tx - (ux / ul) * 4, ty - (uy / ul) * 4],
              to: [tx + (ux / ul) * depth, ty + (uy / ul) * depth],
              width: Math.max(5, (spanW / Math.max(2, tips.length)) * 0.55),
              sliver: cfg.slivers ? idx % 2 === 0 : false,
            };
          });
          return p.org.curtain(targetCanvas, env, builtNotches, innerFn, {
            color: cfg.color ?? '#dce4f4',
            to: cfg.to ?? cfg.shadow,
            whorl,
            creviceShadow: cfg.shadow2 ? { color: cfg.shadow2, opacity: 0.48 } : Boolean(cfg.creviceShadow ?? true),
            parting: cfg.parting ?? true,
            outline: cfg.outline ?? cfg.ink,
          }, (workCanvas) => makeStudio(workCanvas, p, done, out, docSeed, notes, onSubLayer, null, null, null, pinCtx));
        }
        if (fn && typeof fn !== 'function') {
          return p.org.curtain(targetCanvas, mass, notches, null, fn, (workCanvas) => makeStudio(workCanvas, p, done, out, docSeed, notes, onSubLayer, null, null, null, pinCtx));
        }
        return p.org.curtain(targetCanvas, mass, notches, fn, opts, (workCanvas) => makeStudio(workCanvas, p, done, out, docSeed, notes, onSubLayer, null, null, null, pinCtx));
      },
      fan: (spineOrOrigin, opts = {}) => {
        flush3d();
        // Support both `{ root, tip, tiers: 3 }` AND `s.fan([x, y], { span: [a0, a1], radius, tiers: 3 })`!
        const isPtOrigin = Array.isArray(spineOrOrigin) && spineOrOrigin.length === 2 && typeof spineOrOrigin[0] === 'number';
        if ((spineOrOrigin && !Array.isArray(spineOrOrigin) && typeof spineOrOrigin === 'object') || (isPtOrigin && (typeof opts.tiers === 'number' || Array.isArray(opts.span) || opts.radius !== undefined))) {
          const cfg = isPtOrigin ? { root: spineOrOrigin, ...opts } : { ...spineOrOrigin, ...opts };
          const root = cfg.root ?? cfg.origin ?? [targetCanvas.width * 0.5, targetCanvas.height * 0.5];
          const hasSpan = Array.isArray(cfg.span) && cfg.span.length >= 2;
          const a0 = hasSpan ? Number(cfg.span[0]) : null;
          const a1 = hasSpan ? Number(cfg.span[1]) : null;
          const tip = cfg.tip ?? [root[0] + 90, root[1] - 40];
          const dx = tip[0] - root[0], dy = tip[1] - root[1];
          const baseLen = Number(cfg.length ?? cfg.radius ?? Math.max(24, Math.hypot(dx, dy)));
          const centerDeg = hasSpan ? (a0 + a1) * 0.5 : (Math.atan2(dy, dx) * 180) / Math.PI;
          const spread = hasSpan ? Math.abs(a1 - a0) : Number(cfg.spread ?? 48);
          const tierCount = typeof cfg.tiers === 'number' ? Math.max(1, Math.min(5, Math.round(cfg.tiers))) : 0;
          const tiers = Array.isArray(cfg.tiers)
            ? cfg.tiers
            : Array.from({ length: tierCount || 3 }, (_, ti) => {
                const k = tierCount > 1 ? ti / (tierCount - 1) : 0;
                return {
                  count: Math.max(4, Math.round(Number(cfg.count ?? 8) - ti)),
                  length: baseLen * (1 - k * 0.38),
                  width: Number(cfg.width ?? baseLen * 0.145) * (1 - k * 0.15),
                  angleStart: centerDeg - spread * (0.52 - k * 0.10),
                  angleEnd: centerDeg + spread * (0.52 - k * 0.10),
                  bend: cfg.curve ?? cfg.bend ?? 0.22,
                  color: ti === 0 ? studio.mix(cfg.color ?? '#f4f6ff', cfg.shadow ?? '#a8b4dc', 0.12) : (cfg.color ?? '#f4f6ff'),
                  shadow: cfg.shadow ?? '#a8b4dc',
                  lostTips: ti === 0 ? (cfg.lostTips ?? 0.55) : (ti === 1 ? 0.22 : 0.05),
                  ink: ti === tierCount - 1 ? false : cfg.ink,
                };
              });
          p.org.fan(targetCanvas, cfg.spine ?? root, { ...cfg, tiers });
          return;
        }
        p.org.fan(targetCanvas, spineOrOrigin, opts);
      },
      airbrush: (target, opts = {}) => { flush3d(); p.org.airbrush(targetCanvas, target, opts); },
      blush: (target, opts = {}) => { flush3d(); p.org.airbrush(targetCanvas, target, { color: '#f5a8bc', opacity: 0.42, softness: 0.88, ...opts }); },
      celShade: (shape, opts = {}) => { flush3d(); p.org.celShade(targetCanvas, shape, opts); },
      brush: (pts, opts = {}) => {
        flush3d();
        const bOpts = opts && opts.hardSide !== undefined && opts.softSide === undefined
          ? { ...opts, softSide: -Number(opts.hardSide), softness: opts.softness ?? opts.edgeSoft }
          : opts;
        p.org.brush(targetCanvas, pts, bOpts);
      },
      fold: (anchor, targets, opts = {}) => {
        flush3d();
        if (anchor && !Array.isArray(anchor) && typeof anchor === 'object') {
          const cfg = anchor;
          const list = Array.isArray(cfg.folds) ? cfg.folds : (Array.isArray(cfg.pts) ? [cfg.pts] : []);
          p.org.fold(targetCanvas, cfg.anchor ?? null, list, { ...cfg, ...(targets || {}), ink: cfg.ink ?? cfg.crease });
          return;
        }
        if (Array.isArray(anchor) && Array.isArray(anchor[0]) && (!Array.isArray(targets) || !targets.length)) {
          p.org.fold(targetCanvas, null, [anchor], targets && typeof targets === 'object' ? targets : opts);
          return;
        }
        p.org.fold(targetCanvas, anchor, targets, opts);
      },
      tufts: (spine, opts = {}) => { flush3d(); p.org.tufts(targetCanvas, spine, opts); },
      locks: (spine, opts = {}) => { flush3d(); p.org.tufts(targetCanvas, spine, { style: 'hair', ...opts }); },
      feathers: (spine, opts = {}) => { flush3d(); p.org.tufts(targetCanvas, spine, { style: 'feather', ...opts }); },
      fur: (spine, opts = {}) => { flush3d(); p.org.tufts(targetCanvas, spine, { style: 'fur', ...opts }); },
      iris: (center, opts = {}) => {
        flush3d();
        let c = center;
        let io = opts || {};
        if (center && !Array.isArray(center) && typeof center === 'object' && (center.at || center.center || center.x !== undefined)) {
          io = { ...center, ...io };
          c = io.at ?? io.center ?? [io.x ?? 0, io.y ?? 0];
        }
        const sz = io.size;
        const rx = io.rx ?? (Array.isArray(sz) ? sz[0] : sz);
        const ry = io.ry ?? (Array.isArray(sz) ? (sz[1] ?? sz[0]) : undefined);
        p.org.iris(targetCanvas, c, {
          ...io,
          rx,
          ry,
          color: io.color ?? io.iris,
          dark: io.dark ?? io.deep,
          shape: io.shape ?? io.kind,
          lashColor: io.lashColor ?? (typeof io.lash === 'string' ? io.lash : undefined),
        });
      },
      eye: (center, opts = {}) => studio.iris(center, opts),
      headGuide: (opts = {}) => p.org.headGuide(opts),
      pose: (opts = {}) => p.org.pose(opts),
      persp: (opts = {}) => p.org.persp(opts),
      head: (opts = {}) => {
        markSolid();
        flush3d();
        const res = pushSubjectBox(figs.head(studio, opts));
        measureAnatomy('head', res.height);
        if (res) recordAutoPins(opts.id ?? pinCtx?.layerName ?? 'head', { center: res.center, eyeL: res.eyeL, eyeR: res.eyeR, crown: res.crown, chin: res.chin, neckBase: res.neckBase });
        return res;
      },
      hand: (opts = {}) => {
        markSolid(); flush3d();
        measureAnatomy('hand', Number(opts.size ?? 26));
        return pushSubjectBox(figs.hand(studio, opts));
      },
      umbrella: (opts = {}) => {
        markSolid();
        flush3d();
        const res = pushSubjectBox(figs.umbrella(studio, opts));
        if (res) recordAutoPins(opts.id ?? pinCtx?.layerName ?? 'umbrella', { grip: res.grip ?? opts.grip ?? opts.at, top: res.top ?? res.tip });
        return res;
      },
      figure: (opts = {}) => {
        markSolid();
        flush3d();
        const res = pushSubjectBox(figs.figure(studio, opts));
        measureAnatomy('head', res.headHeight ?? res.head?.height);
        if (res) recordAutoPins(opts.id ?? pinCtx?.layerName ?? 'fig', { head: res.head?.center, eyeL: res.head?.eyeL, eyeR: res.head?.eyeR, neck: res.neck, chest: res.chest, waist: res.waist, lHand: res.lHand, rHand: res.rHand, lFoot: res.lFoot, rFoot: res.rFoot });
        return res;
      },
      bust: (opts = {}) => {
        markSolid();
        flush3d();
        const res = pushSubjectBox(figs.bust(studio, opts));
        measureAnatomy('head', res.headHeight ?? res.head?.height);
        if (res) recordAutoPins(opts.id ?? pinCtx?.layerName ?? 'fig', { head: res.head?.center, eyeL: res.head?.eyeL, eyeR: res.head?.eyeR, neck: res.neck, chest: res.chest, waist: res.waist, lHand: res.lHand, rHand: res.rHand });
        return res;
      },
      creature: (opts = {}) => { markSolid(); flush3d(); return pushSubjectBox(creatures.creature(studio, opts)); },
      flock: (opts = {}) => { markSolid(); flush3d(); return pushSubjectBox(creatures.flock(studio, opts)); },
      rays: (opts = {}) => { markAtmo(); flush3d(); p.rays(targetCanvas, { rays: true, ...opts }, done, out ?? targetCanvas); },
      strands: (opts = {}) => { flush3d(); p.strands(targetCanvas, { strands: true, ...opts }); },
      scatter: (region = {}, optsOrFn = {}, maybeFn) => {
        flush3d();
        if (!Array.isArray(region)) return p.scatter(targetCanvas, region);
        const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
        const items = scatterInstances(region, typeof optsOrFn === 'function' ? {} : optsOrFn ?? {}, docSeed, p.inside);
        if (typeof fn === 'function') items.forEach((item, i) => {
          ctx.save();
          try { fn(item, i); } finally { ctx.restore(); }
        });
        return items;
      },
      texture: (opts = {}) => { flush3d(); p.texture(targetCanvas, opts); },
      shade: (opts = {}) => { flush3d(); p.shade(targetCanvas, opts); },
      cel: (opts = {}) => { flush3d(); applyCel(targetCanvas, out, opts); },
      relight: (opts = {}) => { flush3d(); applyCel(targetCanvas, out, opts); },
      painterly: (opts = {}) => { flush3d(); applyPainterly(targetCanvas, opts, docSeed); },
      impasto: (opts = {}) => { flush3d(); applyImpasto(targetCanvas, opts, docSeed); },
      paintField: (boxOrRegion, fn) => {
        markSolid();
        flush3d();
        if (typeof boxOrRegion === 'function') return p.paintField(targetCanvas, null, boxOrRegion);
        return p.paintField(targetCanvas, boxOrRegion, fn);
      },
      overpaint: (regionOrOpts = {}, opts = {}) => {
        flush3d();
        const isBoxOrPoly = Array.isArray(regionOrOpts);
        const spec = isBoxOrPoly ? { ...opts, region: regionOrOpts } : { ...regionOrOpts, ...opts };
        p.overpaint(targetCanvas, spec);
      },
      stock: (opts = {}) => { flush3d(); applyStock(targetCanvas, opts, docSeed, Boolean(pixelCfg?.tile)); },
      engrave: (opts = {}) => { flush3d(); applyEngrave(targetCanvas, opts, docSeed); },
      halftone: (opts = {}) => { flush3d(); applyHalftone(targetCanvas, opts); },
      inkpress: (opts = {}) => { flush3d(); applyInkpress(targetCanvas, opts, docSeed); },
      gradeForUi: (opts = {}) => { flush3d(); applyGradeForUi(targetCanvas, opts, docSeed); },
      focalPoint: (opts = {}) => {
        flush3d();
        const fp = computeFocalPoint(targetCanvas, opts);
        const pinName = typeof opts.pin === 'string' && opts.pin.trim() ? opts.pin.trim() : 'focal';
        recordPin(pinName, [fp.x, fp.y]);
        notes.push(`Focal point: object-position: ${fp.objectPosition} (${fp.x},${fp.y}).`);
        return fp;
      },
      ribbon: (pts, opts = {}) => {
        flush3d();
        const spine = typeof pts === 'string' ? polyOf(pts) : Array.isArray(pts) ? pts : [];
        if (spine.length < 2) return;
        const path = resample(spine, 3, false, opts.smooth !== false);
        if (path.length < 2) return;
        const w0 = Number(opts.width0 ?? opts.width ?? 8);
        const w1 = Number(opts.width1 ?? opts.width ?? w0 * 0.45);
        const wave = Number(opts.wave ?? 0);
        const phase = Number(opts.phase ?? 0);
        const left = [], right = [];
        for (let i = 0; i < path.length; i++) {
          const q = path[i];
          const t = i / Math.max(1, path.length - 1);
          const hw = Math.max(0.4, (w0 + (w1 - w0) * t) * 0.5);
          const nx = -Math.sin(q.angle), ny = Math.cos(q.angle);
          const sway = wave ? Math.sin(t * Math.PI * 2.5 + phase) * wave * t : 0;
          const cx = q.x + nx * sway, cy = q.y + ny * sway;
          left.push([cx + nx * hw, cy + ny * hw]);
          right.push([cx - nx * hw, cy - ny * hw]);
        }
        const revRight = [...right].reverse();
        const poly = [...left, ...revRight];
        rawFill(poly, { color: opts.color ?? '#dce6f2', opacity: opts.opacity ?? 1, rough: opts.rough ?? 0, blend: opts.blend });
        if (opts.shadow) {
          const fold = [...left.map((q, i) => [q[0] * 0.42 + right[i][0] * 0.58, q[1] * 0.42 + right[i][1] * 0.58]), ...revRight];
          rawFill(fold, { color: opts.shadow, opacity: opts.shadowOpacity ?? 0.55, rough: 0 });
        }
        if (opts.rim) {
          studio.stroke(left, { brush: 'ink', color: opts.rim, size: opts.rimWidth ?? 1.6, opacity: 0.85 });
        }
      },
      adjust: (opts = {}) => { flush3d(); adjust(targetCanvas, opts, false, docSeed); },
      cam3d: (opts = {}) => {
        if (typeof createCamera3D !== 'function') return null;
        const cam = createCamera3D(studio, opts, out ?? targetCanvas);
        if (cam && typeof cam.horizonY === 'number' && Number.isFinite(cam.horizonY)) {
          recordPin('cam3d.horizon', [W * 0.5, cam.horizonY]);
        }
        return cam;
      },
      pixel: (opts = null) => ensurePixel(opts),
      get px() { return ensurePixel(); },
      layer: (name, optsOrFn, maybeFn) => {
        flush3d();
        const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
        const lOpts = typeof optsOrFn === 'object' && optsOrFn ? optsOrFn : {};
        if (onSubLayer && typeof fn === 'function') onSubLayer(name, lOpts, fn);
      },
    };
    return studio;
  }

  window.PaintStudio = (targetCanvas, opts = {}) => {
    const notes = [];
    const isPixel = Boolean(opts.pixel);
    const pxOpts = typeof opts.pixel === 'object' && opts.pixel ? opts.pixel : {};
    const doc = { size: [targetCanvas.width, targetCanvas.height], seed: opts.seed ?? 1, paper: isPixel ? { type: 'none' } : (opts.paper ?? { type: 'none' }), pixel: opts.pixel };
    const p = painter(doc, notes);
    const done = opts.layers instanceof Map ? opts.layers : new Map();
    const pxCfg = isPixel ? { enabled: true, tile: Boolean(opts.tile), palette: pxOpts.palette, lockPalette: pxOpts.lockPalette } : null;
    const pinCtx = { store: new Map(), rigStore: new Map(), anatomyAlerts: [], measures: {} };
    const s = makeStudio(targetCanvas, p, done, opts.backgroundCanvas ?? targetCanvas, doc.seed, notes, (name, lOpts, fn) => {
      const lc = canvas(targetCanvas.width, targetCanvas.height);
      const ls = makeStudio(lc, p, done, targetCanvas, doc.seed + done.size + 1, notes, null, null, null, pxCfg, { ...pinCtx, layerName: name });
      fn(ls);
      for (const f of ls._autoFlush) f();
      if (lOpts.cel) applyCel(lc, targetCanvas, lOpts.cel);
      if (lOpts.adjust) adjust(lc, lOpts.adjust, false, doc.seed + done.size + 1);
      if (Number(lOpts.defocus) > 0) {
        const bc = blurClamped(lc, Number(lOpts.defocus));
        lc.getContext('2d').clearRect(0, 0, lc.width, lc.height);
        lc.getContext('2d').drawImage(bc, 0, 0);
      }
      const ox = targetCanvas.getContext('2d');
      ox.save();
      if (isPixel) ox.imageSmoothingEnabled = false;
      ox.globalAlpha = clamp(lOpts.opacity ?? 1);
      ox.globalCompositeOperation = BLENDS[lOpts.blend ?? 'normal'] ?? 'source-over';
      ox.drawImage(lc, 0, 0);
      ox.restore();
      if (name) done.set(name, lc);
    }, null, null, pxCfg, pinCtx);
    s.flush = () => { for (const f of s._autoFlush) f(); };
    return s;
  };
  window.PaintStudio.beam = (targetCtxOrCanvas, opts = {}) => {
    const c = targetCtxOrCanvas && targetCtxOrCanvas.canvas ? targetCtxOrCanvas.canvas : targetCtxOrCanvas;
    if (!c || !c.width || !c.height) return;
    const p = painter({ size: [c.width, c.height], seed: opts.seed ?? 1, paper: { type: 'none' } }, []);
    p.beam(c, opts);
  };

  // ---------- the document ----------

  const BLENDS = { normal: 'source-over', multiply: 'multiply', screen: 'screen', overlay: 'overlay', 'soft-light': 'soft-light', 'hard-light': 'hard-light', darken: 'darken', lighten: 'lighten', 'color-burn': 'color-burn', 'color-dodge': 'color-dodge', color: 'color', luminosity: 'luminosity' };

  function createImagePainter(W,H,notes) {
    let lastCutKey = null;
    /** The colour a picture's border shares: the median of its edge pixels, channel by channel. */
    function edgeColor(d, w, h) {
      const rs = [];
      const gs = [];
      const bs = [];
      const take = (x, y) => {
        const i = (y * w + x) * 4;
        if (d[i + 3] < 128) return;
        rs.push(d[i]);
        gs.push(d[i + 1]);
        bs.push(d[i + 2]);
      };
      const step = Math.max(1, Math.floor((w + h) / 400));
      for (let x = 0; x < w; x += step) take(x, 0), take(x, h - 1);
      for (let y = 0; y < h; y += step) take(0, y), take(w - 1, y);
      const mid = (a) => (a.length ? a.sort((p, q) => p - q)[a.length >> 1] : 255);
      return [mid(rs), mid(gs), mid(bs)];
    }

    /**
     * A picture with its ground cut away (key: a colour, or "auto" for the colour its border shares). What is near
     * the key and reaches the border goes (flood: false takes it everywhere, holes too); the edge fades over a band
     * (soft) and its colour is un-mixed from the key, so no fringe of the old ground is left on the new one.
     */
    function cutout(img, item) {
      const w = img.width;
      const h = img.height;
      const c = canvas(w, h);
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.drawImage(img, 0, 0);
      const data = cx.getImageData(0, 0, w, h);
      const d = data.data;
      const [kr, kg, kb] = item.key === 'auto' || item.key === true ? edgeColor(d, w, h) : parseColor(item.key);
      lastCutKey = [Math.round(kr), Math.round(kg), Math.round(kb)];
      const FULL = 441.7;
      const tol = clamp(item.tolerance ?? 0.12) * FULL;
      const band = Math.max(1, clamp(item.soft ?? 0.08) * FULL);
      // Nearness to the key by hue more than by light: the ground darkened under a shadow or a painted edge is still
      // ground. Near black, where hue says nothing, plain colour distance.
      const dist = new Float32Array(w * h);
      const ks = kr + kg + kb;
      for (let i = 0, p = 0; p < w * h; p++, i += 4) {
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        const s = r + g + b;
        dist[p] = s < 45 || ks < 45 ? Math.hypot(r - kr, g - kg, b - kb) : Math.hypot(r / s - kr / ks, g / s - kg / ks, b / s - kb / ks) * FULL * 1.6 + (Math.abs(s - ks) / 3) * 0.35;
      }
      const near = (p) => dist[p] < tol + band;
      const ground = new Uint8Array(w * h);
      if (item.flood === false) for (let p = 0; p < w * h; p++) ground[p] = near(p) ? 1 : 0;
      else {
        const queue = new Int32Array(w * h);
        let head = 0;
        let tail = 0;
        const seed = (p) => {
          if (!ground[p] && near(p)) (ground[p] = 1), (queue[tail++] = p);
        };
        for (let x = 0; x < w; x++) seed(x), seed((h - 1) * w + x);
        for (let y = 0; y < h; y++) seed(y * w), seed(y * w + w - 1);
        while (head < tail) {
          const p = queue[head++];
          const x = p % w;
          if (x > 0) seed(p - 1);
          if (x < w - 1) seed(p + 1);
          if (p >= w) seed(p - w);
          if (p < w * (h - 1)) seed(p + w);
        }
      }
      let cut = 0;
      for (let p = 0, i = 0; p < w * h; p++, i += 4) {
        if (!ground[p]) continue;
        const a = clamp((dist[p] - tol) / band);
        if (a <= 0) {
          d[i + 3] = 0;
          cut++;
          continue;
        }
        // The edge pixel was the subject laid over the key: take the key back out of it.
        for (const [k, v] of [
          [0, kr],
          [1, kg],
          [2, kb],
        ])
          d[i + k] = clamp(Math.round((d[i + k] - (1 - a) * v) / a), 0, 255);
        d[i + 3] = Math.round(d[i + 3] * a);
      }
      // The ring just inside the cut holds anti-aliased mixes of subject and key: each pixel's alpha is how far it lies
      // from the key toward the subject's colour nearby, and that much of the key is taken back out of it.
      const R = Math.max(1, Math.round(item.edge ?? 2));
      const ring = new Uint8Array(w * h);
      let front = [];
      for (let p = 0; p < w * h; p++) {
        if (!ground[p]) continue;
        const x = p % w;
        for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) if (q >= 0 && q < w * h && !ground[q] && !ring[q]) (ring[q] = 1), front.push(q);
      }
      for (let step = 2; step <= R; step++) {
        const next = [];
        for (const p of front) {
          const x = p % w;
          for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) if (q >= 0 && q < w * h && !ground[q] && !ring[q]) (ring[q] = step), next.push(q);
        }
        front = next;
      }
      const reach = R + 2;
      for (let p = 0; p < w * h; p++) {
        if (!ring[p]) continue;
        const x0 = p % w;
        const y0 = (p - x0) / w;
        let fr = 0;
        let fg = 0;
        let fb = 0;
        let n = 0;
        for (let y = Math.max(0, y0 - reach); y <= Math.min(h - 1, y0 + reach); y++)
          for (let x = Math.max(0, x0 - reach); x <= Math.min(w - 1, x0 + reach); x++) {
            const q = y * w + x;
            if (ground[q] || ring[q]) continue;
            fr += d[q * 4];
            fg += d[q * 4 + 1];
            fb += d[q * 4 + 2];
            n++;
          }
        if (!n) continue;
        const F = [fr / n - kr, fg / n - kg, fb / n - kb];
        const i = p * 4;
        const C = [d[i] - kr, d[i + 1] - kg, d[i + 2] - kb];
        const len = F[0] * F[0] + F[1] * F[1] + F[2] * F[2];
        if (len < 1) continue;
        const a = clamp((C[0] * F[0] + C[1] * F[1] + C[2] * F[2]) / len);
        if (a >= 0.98) continue;
        if (a <= 0.02) {
          d[i + 3] = 0;
          continue;
        }
        const K = [kr, kg, kb];
        for (let k = 0; k < 3; k++) d[i + k] = clamp(Math.round((d[i + k] - (1 - a) * K[k]) / a), 0, 255);
        d[i + 3] = Math.round(d[i + 3] * a);
      }
      cx.putImageData(data, 0, 0);
      if (cut === 0) notes.push(`Nothing of "${item.image}" was near the key colour, so nothing was cut away.`);
      else if (cut > 0.97 * w * h) notes.push(`Almost all of "${item.image}" was cut away: the tolerance is too wide or the key is the subject's colour.`);
      return c;
    }

    /** A picture from a file, under or over what is painted: placed in a box, fitted by cover, contain or stretch. */
    function image(layer, item, picture) {
      if (!picture) {
        notes.push(`No picture for "${item.image}".`);
        return;
      }
      const img = item.key ? cutout(picture, item) : picture;
      const [bx0, by0, bx1, by1] = item.box ?? [0, 0, W, H];
      const bw = bx1 - bx0;
      const bh = by1 - by0;
      const fit = item.fit ?? 'cover';
      let dw = bw;
      let dh = bh;
      if (fit !== 'stretch') {
        const k = fit === 'contain' ? Math.min(bw / img.width, bh / img.height) : Math.max(bw / img.width, bh / img.height);
        dw = img.width * k;
        dh = img.height * k;
      }
      const lx = layer.getContext('2d');
      lx.save();
      lx.globalAlpha = clamp(item.opacity ?? 1);
      lx.globalCompositeOperation = item.blend ?? 'source-over';
      lx.beginPath();
      lx.rect(bx0, by0, bw, bh);
      lx.clip();
      const [sx, sy, sw, sh] = item.crop ?? [0, 0, img.width, img.height];
      const scale = fit === 'stretch' ? 1 : 1;
      lx.drawImage(img, sx, sy, sw, sh, bx0 + (bw - dw * scale) / 2, by0 + (bh - dh * scale) / 2, dw * scale, dh * scale);
      lx.restore();
    }
    return { image, cutKey: () => lastCutKey };
  }

  async function loadImages(doc) {
    const out = new Map();
    for (const layer of doc.layers ?? []) {
      for (const item of layer.items ?? []) {
        if (item.image && item.src && !out.has(item.image)) {
          const img = new Image();
          img.src = item.src;
          try {
            await img.decode();
            out.set(item.image, img);
          } catch {
            out.set(item.image, null);
          }
        }
      }
    }
    return out;
  }

  const MEM_SLOTS = (window.__paintMemSlots = window.__paintMemSlots || new Map());
  const MEM_FALLBACK = (window.__paintMemFallback = window.__paintMemFallback || new Map());
  const cloneLayerCanvas = (src) => {
    const copy = canvas(src.width, src.height);
    copy.getContext('2d').drawImage(src, 0, 0);
    return copy;
  };
  const putLru = (map, key, val, limit) => {
    if (!key) return;
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  window.__paint = async (input, cacheInput = null) => {
    const notes = [];
    const layerErrors = [];
    const renderedLayers = {};
    let cachedCount = 0;
    const useMem = !!(cacheInput && cacheInput.useMem);
    const drawDataUrl = async (targetC, url) => {
      if (!url || typeof url !== 'string') return false;
      const img = new Image();
      img.src = url;
      try {
        await img.decode();
        const tx = targetC.getContext('2d');
        tx.clearRect(0, 0, targetC.width, targetC.height);
        tx.drawImage(img, 0, 0);
        return true;
      } catch {
        return false;
      }
    };
    const doc = prepare(input, notes);
    const isPixel = Boolean(doc.pixel);
    const pxOpts = typeof doc.pixel === 'object' && doc.pixel ? doc.pixel : {};
    if (isPixel && !input.paper) doc.paper = { type: 'none' };
    const sheetSink = {};
    const pixelCfg = isPixel ? { enabled: true, tile: !!doc.tile, palette: pxOpts.palette, lockPalette: pxOpts.lockPalette, sheetSink } : { enabled: false, tile: !!doc.tile, sheetSink };
    const p = painter(doc, notes);
    const { W, H } = p;
    const images = await loadImages(doc);
    const out = canvas(W, H);
    const ox = out.getContext('2d');
    if (isPixel) ox.imageSmoothingEnabled = false;
    if (doc.background) {
      ox.fillStyle = rgbCss(parseColor(doc.background));
      ox.fillRect(0, 0, W, H);
    }
    // show: false keeps the tooth the media catch and leaves the ground clear: a plate to lay over others.
    if (p.paper.has && doc.paper?.show !== false) ox.drawImage(p.paper.look, 0, 0);
    const groundData = ox.getImageData(0, 0, W, H).data;
    const done = new Map();
    const layerBoxes = [];
    const faceBoxes = [];
    const subjectBoxes = [];
    const lightAlerts = [];
    const contourAlerts = [];
    const flatLayers = [];
    const crispDeferred = [];
    const pinStore = new Map();
    const renderedPins = {};
    const rigStore = new Map();
    const renderedRigs = {};
    const anatomyAlerts = [], measurements = [];
    const renderedAnatomy = {};
    const restoreAnatomy = (li, rigs, meta) => {
      if (rigs) {
        for (const [id, state] of Object.entries(rigs)) rigStore.set(id, state);
        renderedRigs[li] = rigs;
      }
      if (meta) {
        renderedAnatomy[li] = meta;
        measurements.push(meta.measures);
        anatomyAlerts.push(...meta.alerts);
      }
    };
    const craftScale = Math.min(1, 320 / Math.max(1, Math.max(W, H)));
    const craftW = Math.max(32, Math.round(W * craftScale));
    const craftH = Math.max(32, Math.round(H * craftScale));
    const solidMask = new Uint8Array(craftW * craftH);

    const updateSolidMask = (ld, isAtmoLayer, layerOpacity = 1) => {
      const op = clamp(layerOpacity ?? 1);
      if (op <= 0.05) return;
      for (let cy = 0; cy < craftH; cy++) {
        const sy = Math.min(H - 1, Math.floor(((cy + 0.5) * H) / craftH));
        for (let cx = 0; cx < craftW; cx++) {
          const sx = Math.min(W - 1, Math.floor(((cx + 0.5) * W) / craftW));
          const a = ld[(sy * W + sx) * 4 + 3] * op;
          if (isAtmoLayer) {
            if (a >= 72) solidMask[cy * craftW + cx] = 0;
          } else if (a >= 155) {
            solidMask[cy * craftW + cx] = 1;
          }
        }
      }
    };

    const recordLayer = (name, c, opts = {}, bgCanvas = null, isAtmoCallOnly = false, layerIdx = -1) => {
      const ld = c.getContext('2d').getImageData(0, 0, W, H).data;
      const blendMode = String(opts.blend ?? 'normal');
      const lname = name ? String(name).toLowerCase() : '';
      const namedAtmo = /(sky|mist|fog|haze|cloud|rain|water|glow|fx|atmo|ray|vignette)/.test(lname);
      const isAtmo = Boolean(isAtmoCallOnly) || namedAtmo || blendMode !== 'normal';
      updateSolidMask(ld, isAtmo, opts.opacity ?? 1);
      if (!name) return;
      done.set(name, c);
      const checkLight = bgCanvas && blendMode === 'normal' && !(opts.cel && typeof opts.cel === 'object' && opts.cel.ambient);
      const bd = checkLight ? bgCanvas.getContext('2d').getImageData(0, 0, W, H).data : null;
      let lx0 = W, ly0 = H, lx1 = -1, ly1 = -1;
      let covPx = 0, opaquePx = 0, sampleTotal = 0, lLumSum = 0, bLumSum = 0, localGradSum = 0, localGradN = 0;
      let contourN = 0, contourMergeN = 0, contourDeltaSum = 0;
      for (let y = 0; y < H; y += 2) {
        for (let x = 0; x < W; x += 2) {
          sampleTotal++;
          const idx = (y * W + x) * 4;
          const a = ld[idx + 3];
          if (a > 16) {
            covPx++;
            if (a > 180) opaquePx++;
            if (x < lx0) lx0 = x;
            if (x > lx1) lx1 = x;
            if (y < ly0) ly0 = y;
            if (y > ly1) ly1 = y;
            if (a > 160 && x + 4 < W && y + 4 < H) {
              const idxR = (y * W + (x + 4)) * 4;
              const idxD = ((y + 4) * W + x) * 4;
              if (ld[idxR + 3] > 160 && ld[idxD + 3] > 160) {
                localGradSum += Math.abs(ld[idx] - ld[idxR]) + Math.abs(ld[idx + 1] - ld[idxR + 1]) + Math.abs(ld[idx + 2] - ld[idxR + 2])
                  + Math.abs(ld[idx] - ld[idxD]) + Math.abs(ld[idx + 1] - ld[idxD + 1]) + Math.abs(ld[idx + 2] - ld[idxD + 2]);
                localGradN++;
              }
            }
            if (bd && a > 120) {
              const fgL = (0.2126 * ld[idx] + 0.7152 * ld[idx + 1] + 0.0722 * ld[idx + 2]) / 255;
              const bgL = (0.2126 * bd[idx] + 0.7152 * bd[idx + 1] + 0.0722 * bd[idx + 2]) / 255;
              lLumSum += fgL;
              bLumSum += bgL;
              if (!isAtmo && a > 170 && x >= 4 && x + 4 < W && y >= 4 && y + 4 < H) {
                const aL = ld[(y * W + (x - 4)) * 4 + 3];
                const aR = ld[(y * W + (x + 4)) * 4 + 3];
                const aU = ld[((y - 4) * W + x) * 4 + 3];
                const aD = ld[((y + 4) * W + x) * 4 + 3];
                if (aL < 28 || aR < 28 || aU < 28 || aD < 28) {
                  const extX = aL < 28 ? x - 4 : aR < 28 ? x + 4 : x;
                  const extY = aU < 28 ? y - 4 : aD < 28 ? y + 4 : y;
                  const bIdx = (extY * W + extX) * 4;
                  const extBgL = (0.2126 * bd[bIdx] + 0.7152 * bd[bIdx + 1] + 0.0722 * bd[bIdx + 2]) / 255;
                  const dL = Math.abs(fgL - extBgL);
                  contourN++;
                  contourDeltaSum += dL;
                  if (dL < 0.055) contourMergeN++;
                }
              }
            }
          }
        }
      }
      if (lx1 >= 0) {
        const bw = Math.min(W - lx0, lx1 - lx0 + 2);
        const bh = Math.min(H - ly0, ly1 - ly0 + 2);
        const cov = sampleTotal > 0 ? covPx / sampleTotal : 0;
        const opaqueCov = sampleTotal > 0 ? opaquePx / sampleTotal : 0;
        if (layerIdx === 0 && cov > 0.88 && !isAtmoCallOnly && localGradN > 80 && (localGradSum / (localGradN * 6)) < 2.8) {
          // Base full-bleed sky wash on layer 0: treat as open sky atmosphere, never solid structural object
          solidMask.fill(0);
        }
        if (bw < W * 0.96 || bh < H * 0.96) layerBoxes.push({ name: String(name), box: [lx0, ly0, bw, bh], cov: +cov.toFixed(3), opaqueCov: +opaqueCov.toFixed(3), blend: blendMode, isAtmo });
        if (!isAtmo && layerIdx !== 0 && cov >= 0.06 && cov <= 0.72 && localGradN > 120) {
          const avgMicro = localGradSum / (localGradN * 6);
          if (avgMicro < 2.0) flatLayers.push({ name: String(name), microDetail: +avgMicro.toFixed(1) });
        }
        if (bd && cov >= 0.01 && cov <= 0.40 && covPx > 40) {
          const lm = lLumSum / covPx;
          const bm = bLumSum / covPx;
          if (lm > 0.62 && bm < 0.34 && (lm - bm) > 0.36) {
            lightAlerts.push({ name: String(name), layerLum: Math.round(lm * 100), bgLum: Math.round(bm * 100) });
          }
          if (!isAtmo && layerIdx > 0 && contourN >= 28 && contourMergeN / contourN >= 0.72) {
            contourAlerts.push({
              name: String(name),
              mergePct: Math.round((contourMergeN / contourN) * 100),
              deltaLum: Math.round((contourDeltaSum / contourN) * 100),
            });
          }
        }
      }
    };
    const applyLayerLightWrap = (c, bg, amount) => {
      const strength = typeof amount === 'number' ? clamp(amount, 0, 1) : 0.42;
      if (strength <= 0.01 || isPixel) return;
      const blurredBg = blurClamped(bg, 4);
      const cx = c.getContext('2d');
      const ld = cx.getImageData(0, 0, W, H);
      const px = ld.data;
      const bd = blurredBg.getContext('2d').getImageData(0, 0, W, H).data;
      const alphaBlur = blurClamped(c, 3).getContext('2d').getImageData(0, 0, W, H).data;
      for (let i = 0; i < px.length; i += 4) {
        const a = px[i + 3];
        if (a < 24) continue;
        const rim = Math.max(0, (255 - alphaBlur[i + 3]) / 255);
        if (rim <= 0.04) continue;
        const bLum = (0.2126 * bd[i] + 0.7152 * bd[i + 1] + 0.0722 * bd[i + 2]) / 255;
        if (bLum <= 0.56) continue;
        const k = clamp(rim * ((bLum - 0.56) / 0.44) * strength * 0.85, 0, 0.65);
        px[i] = Math.round(255 - ((255 - px[i]) * (255 - bd[i] * k)) / 255);
        px[i + 1] = Math.round(255 - ((255 - px[i + 1]) * (255 - bd[i + 1] * k)) / 255);
        px[i + 2] = Math.round(255 - ((255 - px[i + 2]) * (255 - bd[i + 2] * k)) / 255);
      }
      cx.putImageData(ld, 0, 0);
    };
    const compositeLayer = (c, layer, li, isAtmoCallOnly = false) => {
      if (layer.cel) applyCel(c, out, layer.cel);
      if (layer.lightWrap) applyLayerLightWrap(c, out, layer.lightWrap);
      if (layer.adjust) adjust(c, layer.adjust, !!doc.tile, (doc.seed ?? 1) + li);
      if (Number(layer.defocus) > 0) {
        const blurred = blurClamped(c, Number(layer.defocus));
        const cx = c.getContext('2d');
        cx.clearRect(0, 0, W, H);
        cx.drawImage(blurred, 0, 0);
      }
      if (layer.clip && done.has(layer.clip)) {
        const cx = c.getContext('2d');
        cx.globalCompositeOperation = 'destination-in';
        cx.drawImage(done.get(layer.clip), 0, 0);
      }
      recordLayer(layer.name, c, layer, out, isAtmoCallOnly, li);
      if (layer.crisp && doc.adjust?.painterly) {
        // Hold crisp fine-line/focal layers to composite cleanly right after painterly Kuwahara pass, before bloom/grading
        crispDeferred.push({ c, opacity: clamp(layer.opacity ?? 1), blend: BLENDS[layer.blend ?? 'normal'] ?? 'source-over' });
        return;
      }
      ox.save();
      ox.globalAlpha = clamp(layer.opacity ?? 1);
      ox.globalCompositeOperation = BLENDS[layer.blend ?? 'normal'] ?? 'source-over';
      ox.drawImage(c, 0, 0);
      ox.restore();
    };
    const runScript = async (code, targetC, label, li, isDocScript = false, trace = null, layerPinBag = null, layerName = null, measures = {}) => {
      try {
        const curPinCtx = { rigStore, anatomyAlerts, measures, store: pinStore, layerPins: layerPinBag, layerName: layerName ?? label };
        const studio = makeStudio(targetC, p, done, out, (doc.seed ?? 1) + li * 17, notes, (subName, subOpts, fn) => {
          const sc = canvas(W, H);
          const bgSnap = isDocScript ? out : (() => {
            const m = canvas(W, H);
            const mx = m.getContext('2d');
            if (isPixel) mx.imageSmoothingEnabled = false;
            mx.drawImage(out, 0, 0);
            mx.drawImage(targetC, 0, 0);
            return m;
          })();
          const subTrace = { subjects: subjectBoxes, atmoOps: 0, solidOps: 0 };
          const subStudio = makeStudio(sc, p, done, bgSnap, (doc.seed ?? 1) + done.size * 23 + 5, notes, null, faceBoxes, subTrace, pixelCfg, { ...curPinCtx, layerName: subName || layerName });
          fn(subStudio);
          for (const f of subStudio._autoFlush) f();
          const subAtmoOnly = subTrace.atmoOps > 0 && subTrace.solidOps === 0;
          if (isDocScript) {
            compositeLayer(sc, { ...subOpts, name: subName }, li + done.size + 1, subAtmoOnly);
          } else {
            if (subOpts.cel) applyCel(sc, bgSnap, subOpts.cel);
            if (subOpts.adjust) adjust(sc, subOpts.adjust, !!doc.tile, (doc.seed ?? 1) + li + done.size + 1);
            if (Number(subOpts.defocus) > 0) {
              const blurred = blurClamped(sc, Number(subOpts.defocus));
              const sx = sc.getContext('2d');
              sx.clearRect(0, 0, W, H);
              sx.drawImage(blurred, 0, 0);
            }
            recordLayer(subName, sc, subOpts, bgSnap, subAtmoOnly, li);
            const tx = targetC.getContext('2d');
            tx.save();
            if (isPixel) tx.imageSmoothingEnabled = false;
            tx.globalAlpha = clamp(subOpts.opacity ?? 1);
            tx.globalCompositeOperation = BLENDS[subOpts.blend ?? 'normal'] ?? 'source-over';
            tx.drawImage(sc, 0, 0);
            tx.restore();
          }
          }, faceBoxes, trace, pixelCfg, curPinCtx);
        let fn;
        if (typeof code === 'function') {
          fn = code;
        } else {
          const trimmed = String(code).trim();
          if (/^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(trimmed)) {
            fn = new Function('return (' + trimmed.replace(/;+\s*$/, '') + ');')();
          } else {
            fn = new Function('s', 'ctx', 'W', 'H', '{\n' + trimmed + '\n}');
          }
        }
        await fn(studio, studio.ctx, W, H);
        for (const f of studio._autoFlush) f();
        return null;
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        notes.push(`${label} script error: ${msg}`);
        return msg;
      }
    };

    if ((typeof doc.script === 'string' && doc.script.trim()) || typeof doc.script === 'function') {
      const c = canvas(W, H);
      const docTrace = { subjects: subjectBoxes, atmoOps: 0, solidOps: 0 };
      const measures = {};
      const docErr = await runScript(doc.script, c, 'Document', 0, true, docTrace, null, null, measures);
      if (!docErr) measurements.push(measures);
      if (docErr) layerErrors.push({ layer: 'document', index: -1, message: docErr });
      compositeLayer(c, { name: doc.scriptLayerName ?? null }, 0, docTrace.atmoOps > 0 && docTrace.solidOps === 0);
    }

    for (const [li, layer] of (doc.layers ?? []).entries()) {
      const c = canvas(W, H);
      const memKey = cacheInput && Array.isArray(cacheInput.memKeys) ? cacheInput.memKeys[li] : null;
      const fbKey = cacheInput && Array.isArray(cacheInput.fbKeys) ? cacheInput.fbKeys[li] : null;
      const memHit = memKey ? MEM_SLOTS.get(memKey) : null;
      const memCanvas = memHit && (memHit.canvas ?? memHit);
      if (memCanvas && memCanvas.width === W && memCanvas.height === H) {
        const cx = c.getContext('2d');
        if (isPixel) cx.imageSmoothingEnabled = false;
        cx.drawImage(memCanvas, 0, 0);
        if (Array.isArray(memHit.faces) && memHit.faces.length) faceBoxes.push(...memHit.faces);
        if (Array.isArray(memHit.subjects) && memHit.subjects.length) subjectBoxes.push(...memHit.subjects);
        if (memHit.pins && typeof memHit.pins === 'object') {
          for (const [pk, pv] of Object.entries(memHit.pins)) pinStore.set(pk, pv);
          renderedPins[li] = memHit.pins;
        }
        restoreAnatomy(li, memHit.rigs, memHit.anatomy);
        if (memHit.sheet && Array.isArray(memHit.sheet.frames)) Object.assign(sheetSink, memHit.sheet);
        cachedCount++;
        compositeLayer(c, layer, li, Boolean(memHit.atmoOnly));
        continue;
      }
      const hitUrl = cacheInput && cacheInput.hitByIndex ? cacheInput.hitByIndex[li] : null;
      if (hitUrl && await drawDataUrl(c, hitUrl)) {
        const hitPins = (cacheInput && cacheInput.pinsByIndex && cacheInput.pinsByIndex[li]) || null;
        if (hitPins && typeof hitPins === 'object') {
          for (const [pk, pv] of Object.entries(hitPins)) pinStore.set(pk, pv);
          renderedPins[li] = hitPins;
        }
        const rigs = cacheInput.rigsByIndex?.[li], anatomy = cacheInput.anatomyByIndex?.[li];
        restoreAnatomy(li, rigs, anatomy);
        if (memKey) putLru(MEM_SLOTS, memKey, { canvas: cloneLayerCanvas(c), faces: [], subjects: [], atmoOnly: false, pins: hitPins, rigs, anatomy }, 96);
        if (fbKey) putLru(MEM_FALLBACK, fbKey, { canvas: cloneLayerCanvas(c), rigs, anatomy }, 64);
        cachedCount++;
        compositeLayer(c, layer, li, false);
        continue;
      }
      const lTrace = { subjects: subjectBoxes, atmoOps: 0, solidOps: 0 };
      for (const item of layer.items ?? []) {
        // A fill names its brush too: it is a fill first.
        if (item.strands) { lTrace.solidOps++; p.strands(c, item); }
        else if (item.scatter) { lTrace.solidOps++; p.scatter(c, item); }
        else if (item.shade) p.shade(c, { ...item, region: Array.isArray(item.region) ? item.region : Array.isArray(item.shade) ? item.shade : item.region });
        else if (item.cast) p.cast(c, { ...item, region: Array.isArray(item.region) ? item.region : Array.isArray(item.cast) ? item.cast : item.region });
        else if (item.rays) { lTrace.atmoOps++; p.rays(c, item, done, out); }
        else if (item.projectLight || item.dapple) { lTrace.atmoOps++; p.projectLight(c, item, done, out); }
        else if (item.rain) { lTrace.atmoOps++; p.rain(c, item); }
        else if (item.beam) { lTrace.atmoOps++; p.beam(c, item); }
        else if (item.water) { lTrace.atmoOps++; p.water(c, item, out); }
        else if (item.foliage) { lTrace.solidOps++; p.foliage(c, item, reliefOf(c)); }
        else if (item.glaze) { lTrace.atmoOps++; p.glaze(c, item); }
        else if (item.motes) { lTrace.atmoOps++; p.motes(c, item); }
        else if (item.dabs) { lTrace.solidOps++; p.dabs(c, item); }
        else if (item.shadow) p.dropShadow(c, item);
        else if (item.cloud) { lTrace.atmoOps++; p.cloud(c, item); }
        else if (item.billow) { lTrace.atmoOps++; p.billow(c, item); }
        else if (item.mist) { lTrace.atmoOps++; p.mist(c, item); }
        else if (item.smudge) p.smudge(c, item);
        else if (item.texture) { lTrace.solidOps++; p.texture(c, item); }
        else if (item.fill) { lTrace.solidOps++; p.fill(c, BLENDS[item.blend] ? { ...item, blend: BLENDS[item.blend] } : item, reliefOf(c)); }
        else if (item.brush === 'knife' || item.knife) { lTrace.solidOps++; p.knife(c, item.knife && typeof item.knife === 'object' ? { ...item, ...item.knife } : item); }
        else if (item.stroke || item.brush) { lTrace.solidOps++; p.stroke(c, BLENDS[item.blend] ? { ...item, blend: BLENDS[item.blend] } : item, out); }
        else if (item.image) { lTrace.solidOps++; p.image(c, BLENDS[item.blend] ? { ...item, blend: BLENDS[item.blend] } : item, images.get(item.image)); }
        else notes.push(`Layer ${layer.name ?? li + 1}: an item needs stroke, knife, smudge, fill, cloud, billow, projectLight, mist, rays, image, strands, scatter, shade, cast or texture.`);
      }
      let scriptErr = null;
      const facesBefore = faceBoxes.length;
      const subjectsBefore = subjectBoxes.length;
      const layerPins = {}, measures = {};
      const previousRigs = new Map(rigStore), alertsBefore = anatomyAlerts.length;
      if ((typeof layer.script === 'string' && layer.script.trim()) || typeof layer.script === 'function') {
        scriptErr = await runScript(layer.script, c, `Layer ${layer.name ?? li + 1}`, li + 1, false, lTrace, layerPins, layer.name ?? `layer_${li + 1}`, measures);
      }
      const atmoOnly = lTrace.atmoOps > 0 && lTrace.solidOps === 0;
      if (scriptErr) {
        rigStore.clear();
        for (const [id, state] of previousRigs) rigStore.set(id, state);
        anatomyAlerts.length = alertsBefore;
        faceBoxes.length = facesBefore;
        subjectBoxes.length = subjectsBefore;
        const lname = String(layer.name ?? `layer_${li + 1}`);
        const memFb = fbKey ? MEM_FALLBACK.get(fbKey) : null;
        const fbUrl = layer.name && cacheInput && cacheInput.fallbackByName ? cacheInput.fallbackByName[layer.name] : null;
        let restored = false;
        const fbCanvas = memFb?.canvas ?? memFb;
        if (fbCanvas && fbCanvas.width === W && fbCanvas.height === H) {
          restoreAnatomy(li, memFb.rigs, memFb.anatomy);
          const cx = c.getContext('2d');
          cx.clearRect(0, 0, W, H);
          cx.drawImage(fbCanvas, 0, 0);
          restored = true;
        } else if (fbUrl) {
          restored = await drawDataUrl(c, fbUrl);
        } else {
          c.getContext('2d').clearRect(0, 0, W, H);
        }
        layerErrors.push({ layer: lname, index: li, message: scriptErr, restored });
      } else {
        const snap = (memKey || fbKey) ? cloneLayerCanvas(c) : null;
        const layerFaces = faceBoxes.slice(facesBefore);
        const layerSubjects = subjectBoxes.slice(subjectsBefore);
        const layerSheet = Array.isArray(sheetSink.frames) && sheetSink.frames.length ? JSON.parse(JSON.stringify(sheetSink)) : null;
        const hasLayerPins = Object.keys(layerPins).length > 0;
        if (hasLayerPins) renderedPins[li] = layerPins;
        const changes = [...rigStore].filter(([id, state]) => previousRigs.get(id) !== state);
        const rigs = changes.length ? Object.fromEntries(changes) : null;
        if (rigs) renderedRigs[li] = rigs;
        const anatomy = Object.keys(measures).length || anatomyAlerts.length > alertsBefore ? { measures, alerts: anatomyAlerts.slice(alertsBefore) } : null;
        if (anatomy) { renderedAnatomy[li] = anatomy; measurements.push(measures); }
        if (memKey && snap) putLru(MEM_SLOTS, memKey, { canvas: snap, faces: layerFaces, subjects: layerSubjects, atmoOnly, sheet: layerSheet, rigs, anatomy, pins: hasLayerPins ? layerPins : null }, 96);
        if (fbKey && snap) putLru(MEM_FALLBACK, fbKey, { canvas: snap, rigs, anatomy }, 64);
        if (!useMem) renderedLayers[li] = c.toDataURL('image/png');
      }
      compositeLayer(c, layer, li, atmoOnly);
    }
    // Measure marks before whole-picture vignette/grain so ink coverage reflects what was actually painted.
    const markData = ox.getImageData(0, 0, W, H).data;
    if (doc.adjust && !isPixel) {
      if (crispDeferred.length && doc.adjust.painterly) {
        // Apply painterly pass first, composite crisp fine-detail layers on top, then finish optical bloom/sCurve/splitTone!
        applyPainterly(out, doc.adjust.painterly, doc.seed ?? 1);
        for (const item of crispDeferred) {
          ox.save();
          ox.globalAlpha = item.opacity;
          ox.globalCompositeOperation = item.blend;
          ox.drawImage(item.c, 0, 0);
          ox.restore();
        }
        const restAdj = { ...doc.adjust };
        delete restAdj.painterly;
        adjust(out, restAdj, !!doc.tile, doc.seed ?? 1);
      } else {
        adjust(out, doc.adjust, !!doc.tile, doc.seed ?? 1);
      }
    }
    const finalData = doc.adjust ? ox.getImageData(0, 0, W, H).data : markData;
    const totalPx = W * H;
    let marked = 0;
    let mx0 = W, my0 = H, mx1 = -1, my1 = -1;
    let lumSum = 0;
    let hiSatPx = 0;
    const hist = new Uint32Array(101);
    const cellLum = new Float64Array(9);
    const cellMark = new Uint32Array(9);
    const cellN = new Uint32Array(9);
    for (let y = 0; y < H; y++) {
      const gy = Math.min(2, Math.floor((y * 3) / H));
      for (let x = 0; x < W; x++) {
        const gx = Math.min(2, Math.floor((x * 3) / W));
        const ci = gy * 3 + gx;
        const i = (y * W + x) * 4;
        cellN[ci]++;
        const diff = Math.abs(markData[i] - groundData[i]) + Math.abs(markData[i + 1] - groundData[i + 1]) + Math.abs(markData[i + 2] - groundData[i + 2]) + Math.abs(markData[i + 3] - groundData[i + 3]);
        if (diff > 18) {
          marked++;
          cellMark[ci]++;
          if (x < mx0) mx0 = x;
          if (x > mx1) mx1 = x;
          if (y < my0) my0 = y;
          if (y > my1) my1 = y;
        }
        const a = finalData[i + 3] / 255;
        const fr = finalData[i], fg = finalData[i + 1], fb = finalData[i + 2];
        if (a > 0.2) {
          const mx = fr > fg ? (fr > fb ? fr : fb) : (fg > fb ? fg : fb);
          const mn = fr < fg ? (fr < fb ? fr : fb) : (fg < fb ? fg : fb);
          if (mx > 46 && (mx - mn) > mx * 0.62) hiSatPx++;
        }
        const lum = ((0.2126 * fr + 0.7152 * fg + 0.0722 * fb) / 255) * a + (1 - a);
        const lp = Math.max(0, Math.min(100, Math.round(lum * 100)));
        lumSum += lp;
        hist[lp]++;
        cellLum[ci] += lp;
      }
    }
    const pctAt = (q) => {
      const want = totalPx * q;
      let acc = 0;
      for (let k = 0; k <= 100; k++) {
        acc += hist[k];
        if (acc >= want) return k;
      }
      return 100;
    };
    let seam = null;
    if (doc.tile && W >= 4 && H >= 4) {
      const stepRGB = (i, j) => (Math.abs(finalData[i] - finalData[j]) + Math.abs(finalData[i + 1] - finalData[j + 1]) + Math.abs(finalData[i + 2] - finalData[j + 2])) / 3;
      let sx = 0, ix = 0, sy = 0, iy = 0;
      const midX = W >> 1;
      const midY = H >> 1;
      for (let y = 0; y < H; y++) {
        sx += stepRGB((y * W + (W - 1)) * 4, (y * W) * 4);
        ix += stepRGB((y * W + (midX - 1)) * 4, (y * W + midX) * 4);
      }
      for (let x = 0; x < W; x++) {
        sy += stepRGB(((H - 1) * W + x) * 4, x * 4);
        iy += stepRGB(((midY - 1) * W + x) * 4, (midY * W + x) * 4);
      }
      seam = { x: +(sx / H).toFixed(1), innerX: +(ix / H).toFixed(1), y: +(sy / W).toFixed(1), innerY: +(iy / W).toFixed(1) };
    }
    let darkPx = 0, midPx = 0, lightPx = 0, blackHolePx = 0;
    for (let k = 0; k <= 4; k++) blackHolePx += hist[k];
    for (let k = 0; k <= 29; k++) darkPx += hist[k];
    for (let k = 30; k <= 72; k++) midPx += hist[k];
    for (let k = 73; k <= 100; k++) lightPx += hist[k];
    const tones = [Math.round((darkPx / totalPx) * 100), Math.round((midPx / totalPx) * 100), Math.round((lightPx / totalPx) * 100)];
    const blackHolePct = Math.round((blackHolePx / totalPx) * 100);
    // Auto-select two crisp 1:1 inspection loupe boxes (Focal + Contact/Detail) without any genre/style assumptions.
    const loupes = [];
    if (!doc.tile && W >= 240 && H >= 180) {
      const gxN = 36, gyN = 22;
      const energy = new Float32Array(gxN * gyN);
      const stepX = Math.max(2, Math.floor(W / 180));
      const stepY = Math.max(2, Math.floor(H / 110));
      for (let y = stepY; y < H - stepY; y += stepY) {
        const gy = Math.min(gyN - 1, Math.floor((y * gyN) / H));
        for (let x = stepX; x < W - stepX; x += stepX) {
          const gx = Math.min(gxN - 1, Math.floor((x * gxN) / W));
          const i0 = (y * W + x) * 4;
          const ix = (y * W + Math.min(W - 1, x + stepX)) * 4;
          const iy = (Math.min(H - 1, y + stepY) * W + x) * 4;
          const r = finalData[i0], g = finalData[i0 + 1], b = finalData[i0 + 2];
          const edge = Math.abs(r - finalData[ix]) + Math.abs(g - finalData[ix + 1]) + Math.abs(b - finalData[ix + 2])
            + Math.abs(r - finalData[iy]) + Math.abs(g - finalData[iy + 1]) + Math.abs(b - finalData[iy + 2]);
          const chroma = Math.max(r, g, b) - Math.min(r, g, b);
          energy[gy * gxN + gx] += edge * 0.72 + chroma * 0.35;
        }
      }
      const cw = clamp(Math.round(W * 0.21), 140, 268);
      const ch = clamp(Math.round(cw * 0.62), 92, 168);
      const clampBox = (cx, cy) => [
        clamp(Math.round(cx - cw * 0.5), 0, Math.max(0, W - cw)),
        clamp(Math.round(cy - ch * 0.5), 0, Math.max(0, H - ch)),
        Math.min(W, cw),
        Math.min(H, ch),
      ];
      // Prefer geometric subject boxes registered by living-form primitives (`faceBoxes` / `subjectBoxes`),
      // then compact opaque non-atmospheric layers ranked by visual edge/chroma energy — zero English word lists.
      const compactLayers = layerBoxes.filter((l) => {
        const areaFrac = (l.box[2] * l.box[3]) / Math.max(1, W * H);
        const solid = (l.opaqueCov ?? l.cov) >= 0.006;
        return !l.isAtmo && l.blend === 'normal' && solid && l.cov >= 0.008 && l.cov <= 0.36 && areaFrac <= 0.45 && l.box[2] >= 32 && l.box[3] >= 32;
      });
      const boxEnergy = ([bx, by, bw, bh]) => {
        const gx0 = Math.max(0, Math.floor((bx * gxN) / W));
        const gx1 = Math.min(gxN - 1, Math.floor(((bx + bw) * gxN) / W));
        const gy0 = Math.max(0, Math.floor((by * gyN) / H));
        const gy1 = Math.min(gyN - 1, Math.floor(((by + bh) * gyN) / H));
        let sum = 0, cnt = 0;
        for (let gy = gy0; gy <= gy1; gy++) {
          for (let gx = gx0; gx <= gx1; gx++) {
            sum += energy[gy * gxN + gx];
            cnt++;
          }
        }
        return cnt ? sum / cnt : 0;
      };
      const rankedCompact = [...compactLayers].sort((a, b) => boxEnergy(b.box) - boxEnergy(a.box));
      const heroLayer = rankedCompact[0] ?? null;
      const primSubj = subjectBoxes.length ? subjectBoxes[subjectBoxes.length - 1] : null;
      const peakIn = (x0, y0, x1, y1, avoid = null, minDist = 0) => {
        let bestV = -1, bx = (x0 + x1) * 0.5, by = (y0 + y1) * 0.5;
        for (let gy = 1; gy < gyN - 1; gy++) {
          const py = ((gy + 0.5) / gyN) * H;
          if (py < y0 || py > y1) continue;
          for (let gx = 1; gx < gxN - 1; gx++) {
            const px = ((gx + 0.5) / gxN) * W;
            if (px < x0 || px > x1) continue;
            if (avoid && Math.hypot(px - avoid[0], py - avoid[1]) < minDist) continue;
            const v = energy[gy * gxN + gx] + 0.5 * (energy[gy * gxN + gx - 1] + energy[gy * gxN + gx + 1] + energy[(gy - 1) * gxN + gx] + energy[(gy + 1) * gxN + gx]);
            if (v > bestV) { bestV = v; bx = px; by = py; }
          }
        }
        return [bx, by];
      };
      let c1;
      let focalLabel = heroLayer ? `2x Focal (${heroLayer.name})` : '2x Focal';
      if (faceBoxes.length) {
        const fb = faceBoxes[faceBoxes.length - 1];
        c1 = [fb[0] + fb[2] * 0.5, fb[1] + fb[3] * 0.48];
        focalLabel = '2x Face';
      } else if (primSubj) {
        c1 = [primSubj[0] + primSubj[2] * 0.5, primSubj[1] + primSubj[3] * 0.30];
        focalLabel = '2x Subject';
      } else if (heroLayer) {
        const [hx, hy, hw, hh] = heroLayer.box;
        c1 = [hx + hw * 0.5, hy + hh * 0.28];
      } else {
        c1 = peakIn(W * 0.1, H * 0.08, W * 0.9, H * 0.9);
      }
      const box1 = clampBox(c1[0], c1[1]);
      loupes.push({ id: 'A', label: focalLabel, box: box1 });
      let c2 = null;
      let label2 = '2x Detail';
      const contactRef = primSubj ?? (heroLayer && heroLayer.box[3] >= 120 ? heroLayer.box : null);
      if (contactRef && contactRef[3] >= 90) {
        const footPt = [contactRef[0] + contactRef[2] * 0.5, contactRef[1] + contactRef[3] * 0.92];
        if (Math.hypot(footPt[0] - c1[0], footPt[1] - c1[1]) >= ch * 0.45) {
          c2 = footPt;
          label2 = heroLayer && !primSubj ? `2x Contact (${heroLayer.name})` : '2x Contact';
        }
      }
      if (!c2) {
        c2 = peakIn(W * 0.08, H * 0.08, W * 0.92, H * 0.92, c1, Math.max(W, H) * 0.28);
      }
      loupes.push({ id: 'B', label: label2, box: clampBox(c2[0], c2[1]) });
    }
    let squint = null;
    if (!doc.tile && W >= 16 && H >= 16) {
      const k = Math.min(1, 160 / Math.max(W, H));
      const sw = Math.max(8, Math.round(W * k));
      const sh = Math.max(8, Math.round(H * k));
      const sc = canvas(sw, sh);
      const sx = sc.getContext('2d');
      sx.drawImage(out, 0, 0, sw, sh);
      const sd = sx.getImageData(0, 0, sw, sh);
      const sp = sd.data;
      for (let i = 0; i < sp.length; i += 4) {
        const a = sp[i + 3] / 255;
        const lum = ((0.2126 * sp[i] + 0.7152 * sp[i + 1] + 0.0722 * sp[i + 2]) / 255) * a + (1 - a);
        const v = lum < 0.3 ? [22, 25, 32] : lum <= 0.72 ? [126, 132, 142] : [242, 244, 247];
        sp[i] = v[0];
        sp[i + 1] = v[1];
        sp[i + 2] = v[2];
        sp[i + 3] = 255;
      }
      sx.putImageData(sd, 0, 0);
      squint = sc.toDataURL('image/png');
    }
    // Fast (<10ms) Non-Coercive Quantitative Telemetry on <=320px resolution-independent downsample:
    // Separates solid structural regions (`solidMask`) from open sky/mist/cloud/water atmosphere so soft gradients
    // and misty low-contrast moods are NEVER penalized; outlier bounds live in `assets/paint/calibration.json`.
    let craft = null;
    if (!doc.tile && !isPixel && W >= 160 && H >= 120) {
      const cw = craftW, ch = craftH;
      let srcC = out, sw = W, sh = H;
      while (sw > cw * 2 && sh > ch * 2) {
        const hc = canvas(Math.max(cw, Math.round(sw * 0.5)), Math.max(ch, Math.round(sh * 0.5)));
        const hg = hc.getContext('2d');
        hg.imageSmoothingQuality = 'high';
        hg.drawImage(srcC, 0, 0, hc.width, hc.height);
        srcC = hc;
        sw = hc.width;
        sh = hc.height;
      }
      const cc = canvas(cw, ch);
      const cg = cc.getContext('2d');
      cg.imageSmoothingQuality = 'high';
      cg.drawImage(srcC, 0, 0, cw, ch);
      const cd = cg.getImageData(0, 0, cw, ch).data;
      const cn = cw * ch;
      const lumA = new Float32Array(cn);
      const rgA = new Float32Array(cn);
      const ybA = new Float32Array(cn);
      const subj = new Uint8Array(cn);
      let subjN = 0, neonSatPx = 0, solidMarkedN = 0;
      for (let i = 0; i < cn; i++) {
        const p4 = i * 4;
        const r = cd[p4], g = cd[p4 + 1], b = cd[p4 + 2];
        const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 2.55;
        lumA[i] = l;
        rgA[i] = (r - g) * 0.5;
        ybA[i] = ((r + g) * 0.5 - b) * 0.5;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        const chrm = mx - mn;
        if (mx > 125 && chrm > mx * 0.84) neonSatPx++;
        if (l < 96 || chrm > 10) { subj[i] = 1; subjN++; }
        if (solidMask[i]) solidMarkedN++;
      }
      if (subjN < cn * 0.12) { subj.fill(1); subjN = cn; }

      const gxF = new Float32Array(cn);
      const gyF = new Float32Array(cn);
      const gmF = new Float32Array(cn);
      for (let y = 1; y < ch - 1; y++) {
        for (let x = 1; x < cw - 1; x++) {
          const i = y * cw + x;
          const dx = (lumA[i + 1] - lumA[i - 1]) * 0.5;
          const dy = (lumA[i + cw] - lumA[i - cw]) * 0.5;
          gxF[i] = dx;
          gyF[i] = dy;
          gmF[i] = Math.hypot(dx, dy);
        }
      }

      const cellEdge = new Float32Array(64);
      const cellEdgeN = new Uint32Array(64);
      for (let y = 4; y < ch - 4; y++) {
        const gy = Math.min(7, (y * 8) / ch | 0);
        for (let x = 4; x < cw - 4; x++) {
          const gx = Math.min(7, (x * 8) / cw | 0);
          cellEdge[gy * 8 + gx] += gmF[y * cw + x];
          cellEdgeN[gy * 8 + gx]++;
        }
      }

      let solidMidSum = 0, solidCSum = 0, solidN = 0;
      let inkN = 0, inkRatioSum = 0, inkRgSum = 0, inkYbSum = 0, inkRg2 = 0, inkYb2 = 0;
      let edgeChainN = 0, microTurnN = 0, straightEdgeN = 0;
      const cellDet = new Float32Array(64);
      const cellCnt = new Uint32Array(64);
      const hasExplicitSolid = solidMarkedN >= cn * 0.08;
      for (let y = 6; y < ch - 6; y++) {
        const gy = Math.min(7, (y * 8) / ch | 0);
        for (let x = 6; x < cw - 6; x++) {
          const i = y * cw + x;
          if (!subj[i]) continue;
          const gx = Math.min(7, (x * 8) / cw | 0);
          const ci = gy * 8 + gx;
          const meanCellG = cellEdgeN[ci] ? cellEdge[ci] / cellEdgeN[ci] : 0;
          const isSolidPx = hasExplicitSolid ? solidMask[i] === 1 : meanCellG >= 1.35;
          const lc = lumA[i];
          const gMag = gmF[i];
          const edge = gMag * 2;
          const lMax = Math.max(lumA[i - 3], lumA[i + 3], lumA[i - cw * 3], lumA[i + cw * 3], lumA[i - 2 - cw * 2], lumA[i + 2 + cw * 2]);
          const bh = lMax - lc;
          const lMid = (lumA[i - 3] + lumA[i + 3] + lumA[i - cw * 3] + lumA[i + cw * 3]) * 0.25;
          const rgMid = (rgA[i - 3] + rgA[i + 3] + rgA[i - cw * 3] + rgA[i + cw * 3]) * 0.25;
          const ybMid = (ybA[i - 3] + ybA[i + 3] + ybA[i - cw * 3] + ybA[i + cw * 3]) * 0.25;
          cellDet[ci] += edge * 0.45 + Math.abs(lc - lMid) * 0.55;
          cellCnt[ci]++;

          // Measure straight CAD wireframes & surface brushwork ONLY on non-atmospheric solid regions
          if (isSolidPx && gMag >= 4.2) {
            const nx = gxF[i] / gMag, ny = gyF[i] / gMag;
            const tx = -ny, ty = nx;
            const xA = Math.round(x - tx * 3), yA = Math.round(y - ty * 3);
            const xB = Math.round(x + tx * 3), yB = Math.round(y + ty * 3);
            const iA = yA * cw + xA, iB = yB * cw + xB;
            if (gmF[iA] >= 3.0 && gmF[iB] >= 3.0) {
              edgeChainN++;
              const dot1 = clamp((gxF[iA] * gxF[iB] + gyF[iA] * gyF[iB]) / (gmF[iA] * gmF[iB]), -1, 1);
              const turnDeg = (Math.acos(dot1) * 180) / Math.PI;
              if (turnDeg >= 19 && turnDeg <= 138) microTurnN++;
              else if (turnDeg < 2.5) {
                const xC = Math.round(x - tx * 5), yC = Math.round(y - ty * 5);
                const xD = Math.round(x + tx * 5), yD = Math.round(y + ty * 5);
                const iC = yC * cw + xC, iD = yD * cw + xD;
                if (gmF[iC] >= 2.8 && gmF[iD] >= 2.8) {
                  const dot2 = clamp((gxF[iC] * gxF[iD] + gyF[iC] * gyF[iD]) / (gmF[iC] * gmF[iD]), -1, 1);
                  if ((Math.acos(dot2) * 180) / Math.PI < 2.8) straightEdgeN++;
                }
              }
            }
          }

          if (bh > 18 && lMax > 25) {
            inkN++;
            inkRatioSum += lc / lMax;
            const ra = rgA[i], yb = ybA[i];
            inkRgSum += ra; inkYbSum += yb;
            inkRg2 += ra * ra; inkYb2 += yb * yb;
          } else if (isSolidPx && edge < 14 && meanCellG >= 1.35) {
            solidMidSum += Math.abs(lc - lMid);
            solidCSum += Math.hypot(rgA[i] - rgMid, ybA[i] - ybMid);
            solidN++;
          }
        }
      }
      const solidBrush = solidN > 60 ? +(solidMidSum / solidN).toFixed(2) : 2.5;
      const solidChroma = solidN > 60 ? +(solidCSum / solidN).toFixed(2) : 2.0;
      const solidCoverage = +(solidMarkedN / Math.max(1, cn)).toFixed(3);
      const microIntricacy = edgeChainN >= 25 ? +((microTurnN / edgeChainN) * 100).toFixed(1) : 45;
      const solidStraightPct = edgeChainN >= 25 ? +((straightEdgeN / edgeChainN) * 100).toFixed(1) : 1.0;
      const pureBlackPct = +((blackHolePx / Math.max(1, totalPx)) * 100).toFixed(2);
      const neonChromaPct = +((neonSatPx / Math.max(1, cn)) * 100).toFixed(2);
      let inkHue = 0, inkRatio = 0;
      if (inkN >= 35) {
        const mR = inkRgSum / inkN, mY = inkYbSum / inkN;
        const vR = Math.max(0, inkRg2 / inkN - mR * mR);
        const vY = Math.max(0, inkYb2 / inkN - mY * mY);
        inkHue = +Math.hypot(Math.sqrt(vR), Math.sqrt(vY)).toFixed(1);
        inkRatio = +(inkRatioSum / inkN).toFixed(2);
      }
      const activeCells = [];
      for (let k = 0; k < 64; k++) if (cellCnt[k] > 8) activeCells.push(cellDet[k] / cellCnt[k]);
      let focus25 = 25;
      if (activeCells.length >= 8) {
        activeCells.sort((a, b) => a - b);
        const sumAll = activeCells.reduce((s, v) => s + v, 0);
        const top = activeCells.slice(Math.floor(activeCells.length * 0.75)).reduce((s, v) => s + v, 0);
        focus25 = sumAll > 1e-4 ? Math.round((top / sumAll) * 100) : 25;
      }
      const dynL = pctAt(0.95) - pctAt(0.05);

      craft = {
        dynL,
        solidBrush,
        solidChroma,
        solidCoverage,
        inkN,
        inkHue,
        inkRatio,
        focus25,
        microIntricacy,
        solidStraightPct,
        pureBlackPct,
        neonChromaPct,
      };
    }
    if (isPixel && pxOpts.quantize && typeof createPixelStudio === 'function') {
      const qOpts = typeof pxOpts.quantize === 'object' ? pxOpts.quantize : {};
      const qPx = createPixelStudio(out, { palette: qOpts.palette ?? pxOpts.palette, lockPalette: true });
      qPx.quantize(qOpts.palette ?? pxOpts.palette, qOpts);
      qPx.flush();
    }
    const pixelScale = isPixel ? Math.max(1, Math.min(16, Math.round(Number(pxOpts.scale ?? 1)))) : 1;
    const exportCanvas = pixelScale > 1 && typeof pxScaleCanvas === 'function' ? pxScaleCanvas(out, pixelScale) : out;
    const pixelStats = isPixel && typeof pxStats === 'function' ? pxStats(out) : null;
    const spriteSheet = Array.isArray(sheetSink.frames) && sheetSink.frames.length
      ? {
          size: [exportCanvas.width, exportCanvas.height],
          nativeSize: [W, H],
          scale: pixelScale,
          frameSize: [sheetSink.frameSize[0] * pixelScale, sheetSink.frameSize[1] * pixelScale],
          nativeFrameSize: sheetSink.frameSize,
          cols: sheetSink.cols,
          rows: sheetSink.rows,
          padding: (sheetSink.padding ?? 0) * pixelScale,
          frames: sheetSink.frames.map((f) => ({ ...f, x: f.x * pixelScale, y: f.y * pixelScale, w: f.w * pixelScale, h: f.h * pixelScale })),
          animations: sheetSink.animations ?? {},
        }
      : null;
    const maxHeadH = measurements.reduce((m, v) => Math.max(m, v.head || 0), 0);
    const handSize = measurements.reduce((m, v) => Math.max(m, v.hand || 0), 0);
    if (maxHeadH > 0 && handSize > maxHeadH * 0.42) anatomyAlerts.push(`hand size ${Math.round(handSize)}px exceeds proportional human scale (~0.31 × head height, ${Math.round(maxHeadH * 0.31)}px)`);
    const stats = {
      markPct: Math.round((marked / totalPx) * 100),
      markBox: mx1 >= 0 ? [mx0, my0, mx1 - mx0 + 1, my1 - my0 + 1] : null,
      lumMean: Math.round(lumSum / totalPx),
      lumRange: [pctAt(0.05), pctAt(0.95)],
      tones,
      blackHolePct,
      hiSatPct: Math.round((hiSatPx / totalPx) * 100),
      craft,
      pixel: isPixel ? { ...(pixelStats || { width: W, height: H }), scale: pixelScale, palette: typeof pxOpts.palette === 'string' ? pxOpts.palette : Array.isArray(pxOpts.palette) ? `custom(${pxOpts.palette.length})` : null } : null,
      lightAlerts: isPixel ? [] : lightAlerts,
      contourAlerts: isPixel ? [] : contourAlerts,
      anatomyAlerts: isPixel ? [] : anatomyAlerts,
      flatLayers: isPixel ? [] : flatLayers,
      loupes: isPixel ? [] : loupes,
      layers: layerBoxes,
      grid: Array.from({ length: 9 }, (_, k) => [cellN[k] ? Math.round(cellLum[k] / cellN[k]) : 100, cellN[k] ? Math.round((cellMark[k] / cellN[k]) * 100) : 0]),
      seam,
    };
    if (p.outOfBounds.n) notes.push(`${p.outOfBounds.n} points lie outside the ${W}×${H} picture.`);
    return {
      png: exportCanvas.toDataURL('image/png'),
      nativePng: pixelScale > 1 ? out.toDataURL('image/png') : undefined,
      squint: isPixel ? null : squint,
      notes,
      layerErrors,
      renderedLayers,
      renderedPins,
      renderedRigs,
      renderedAnatomy,
      pins: Object.fromEntries(pinStore),
      cachedCount,
      size: [exportCanvas.width, exportCanvas.height],
      nativeSize: [W, H],
      pixelScale,
      spriteSheet,
      stats,
      cutKey: p.cutKey(),
    };
  };
