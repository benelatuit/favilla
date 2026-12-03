// Favilla paint engine — core 2D painter (strokes, fills, perspective materials, cutouts, shading, textures).
  // ---------- the painter ----------

  /** The blend names a document uses, as canvas operations (for the generators inside the painter). */
  const BLENDS_IN = { normal: 'source-over', multiply: 'multiply', screen: 'screen', overlay: 'overlay', 'soft-light': 'soft-light', 'hard-light': 'hard-light', darken: 'darken', lighten: 'lighten', 'color-burn': 'color-burn', 'color-dodge': 'color-dodge', color: 'color', luminosity: 'luminosity' };

  const materialColors = {
    foliage: '#3f6b46', bark: '#5b4a3e', masonry: '#8b857c', shingle: '#4c545e',
    woven: '#c8bfa8', waterRipple: '#2b5870',
  };

  function paintMaterial(ctx, relief, W, H, seed, target, kind, opts = {}) {
    if (!Object.hasOwn(materialColors, kind)) return;
    const layerMask = target == null || target === 'layer';
    const hasOutline = Boolean(target && !Array.isArray(target) && Array.isArray(target.outline));
    if (hasOutline && opts.color == null && target.color) opts = { color: target.color, ...opts };
    let shape = layerMask ? [0, 0, W, H] : (hasOutline ? target.outline : target);
    if (Array.isArray(shape) && typeof shape[0] === 'number') shape = { rect: shape };
    if (kind === 'foliage' && shape && !Array.isArray(shape) && (Array.isArray(shape.ellipse) || Array.isArray(shape.circle))) {
      const e = shape.ellipse ?? [shape.circle[0], shape.circle[1], shape.circle[2], shape.circle[2]];
      const [cx, cy, rx, ry, rot = 0] = e, cr = Math.cos(rot), sr = Math.sin(rot), rCrown = rng((opts.seed ?? seed) ^ 0x5f3759df);
      const p1 = rCrown() * 6.28, p2 = rCrown() * 6.28, p3 = rCrown() * 6.28;
      shape = Array.from({ length: 40 }, (_, i) => {
        const a = (i / 40) * Math.PI * 2;
        const lobe = 0.9 + 0.13 * Math.sin(5 * a + p1) + 0.08 * Math.cos(9 * a + p2) + 0.05 * Math.sin(15 * a + p3);
        const ux = Math.cos(a) * rx * lobe, uy = Math.sin(a) * ry * lobe;
        return [cx + ux * cr - uy * sr, cy + ux * sr + uy * cr];
      });
    }
    const contours = regionPolygons(shape);
    if (!contours.length) return;
    const path = new Path2D(), bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const contour of contours) {
      contour.forEach(([x,y], i) => {
        if (!i) path.moveTo(x,y); else path.lineTo(x,y);
        bounds[0] = Math.min(bounds[0],x); bounds[1] = Math.min(bounds[1],y);
        bounds[2] = Math.max(bounds[2],x); bounds[3] = Math.max(bounds[3],y);
      });
      path.closePath();
    }
    const [left, top, right, bottom] = bounds, w = right-left, h = bottom-top;
    const opacity = clamp(opts.opacity ?? ((layerMask || hasOutline) && kind === 'woven' ? .32 : 1));
    if (!(w > 0 && h > 0 && right > 0 && bottom > 0 && left < W && top < H && opacity)) return;
    const corners = contours[0];
    const turns = corners.length === 4 ? corners.map(([x,y], i) => {
      const [ax,ay] = corners[(i+1)%4], [bx,by] = corners[(i+2)%4];
      return (ax-x)*(by-ay) - (ay-y)*(bx-ax);
    }) : [];
    const convex = contours.length === 1 && turns.length && (turns.every(t => t > 0) || turns.every(t => t < 0));
    let quad = [[left,top],[right,top],[right,bottom],[left,bottom]];
    if (convex && opts.perspective !== false) quad = corners;
    else if (!convex && opts.perspective !== false && opts.horizonY != null) {
      const far = clamp((top-opts.horizonY)/Math.max(1,bottom-opts.horizonY), 0.15, 1);
      // A trapezoid wider than the clip at its foot keeps the target fully covered.
      const mid = (left+right)*0.5;
      quad = [[left,top],[right,top],[mid+w/(2*far),bottom],[mid-w/(2*far),bottom]];
    }
    const map = materialFrame(quad,w,h);
    if (!map) return;
    const recording = opts.relief !== false ? relief : null;
    const mask = layerMask && recording ? ctx.getImageData(0,0,W,H).data : null;
    const within = mask ? (x,y) => mask[4*(Math.floor(y)*W+Math.floor(x))+3] > 0
      : contours.length > 1 ? (x,y) => ctx.isPointInPath(path,x,y,'evenodd') : undefined;
    // Compose the whole treatment once. In particular, source-atop keeps fractional
    // edge alpha unchanged on a layer mask, even where many little marks overlap.
    const bx0 = Math.max(0,Math.floor(left)), by0 = Math.max(0,Math.floor(top));
    const plate = canvas(Math.min(W,Math.ceil(right))-bx0,Math.min(H,Math.ceil(bottom))-by0), bx = plate.getContext('2d');
    const heights = recording && canvas(plate.width,plate.height).getContext('2d', { willReadFrequently: true });
    for (const c of [bx, heights]) if (c) { c.translate(-bx0,-by0); c.clip(path,'evenodd'); }
    const angle = (opts.angle ?? 0) * Math.PI / 180, co = Math.cos(angle), si = Math.sin(angle);
    const sw = w*Math.abs(co)+h*Math.abs(si), sh = w*Math.abs(si)+h*Math.abs(co);
    const rotate = ([x,y]) => [(x-sw/2)*co-(y-sh/2)*si+w/2,(x-sw/2)*si+(y-sh/2)*co+h/2];
    // Clip in UV before the divide. Oversized leaves and tiles crossing a vanishing
    // line must not wrap around and leave a stray polygon on the other side.
    function project(points) {
      let p = angle ? points.map(rotate) : points;
      for (const [axis, limit, sign] of [[0,0,1],[1,0,1],[0,w,-1],[1,h,-1]]) {
        if (!p.some(q => sign*(q[axis]-limit) < 0)) continue;
        const clipped = [];
        let a = p[p.length-1];
        for (const b of p) {
          const da = sign*(a[axis]-limit), db = sign*(b[axis]-limit);
          if ((da < 0) !== (db < 0)) {
            const t = da/(da-db);
            clipped.push([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]);
          }
          if (db >= 0) clipped.push(b);
          a = b;
        }
        p = clipped;
      }
      return p.map(map);
    }
    const face = (points, color, z) => {
      const poly = project(points);
      if (poly.length < 3) return;
      const mark = new Path2D();
      poly.forEach(([x,y],i) => i ? mark.lineTo(x,y) : mark.moveTo(x,y)); mark.closePath();
      bx.fillStyle = rgbCss(color); bx.fill(mark);
      if (heights) { const v = Math.round(255*z); heights.fillStyle = `rgb(${v},${v},${v})`; heights.fill(mark); }
    };
    const dome = (x,y,rx,ry) => {
      if (!recording) return;
      const edge = project(Array.from({length:16}, (_,i) => [x+rx*Math.cos(i*Math.PI/8), y+ry*Math.sin(i*Math.PI/8)]));
      if (edge.length < 3) return;
      const xs = edge.map(p=>p[0]), ys = edge.map(p=>p[1]);
      const l = Math.min(...xs), r = Math.max(...xs), t = Math.min(...ys), b = Math.max(...ys);
      recording.dome((l+r)/2,(t+b)/2,(r-l)/2,(b-t)/2,{ z: opts.z ?? 0, height: 0.17, blend: opacity });
    };
    const draw = () => {
      materialMarks(kind, sw, sh, rng(opts.seed ?? seed), opts, face, dome,
        ((opts.sunX ?? left+w/2)-left)/w*sw, Math.min(1,((opts.horizonY ?? top)-top)/h)*sh);
      if (!heights) return;
      // Differentiate the projected height plate, not the pigment. A moss colour change
      // is not a cliff, and a foreshortened tile lip must turn its normal in screen space.
      const pw = plate.width, ph = plate.height, data = heights.getImageData(0,0,pw,ph).data;
      const sx = (recording.rw || W)/W, sy = (recording.rh || H)/H;
      for (let j = Math.ceil(by0*sy-0.5); j < (by0+ph)*sy-0.5; j++) {
        const y = (j+0.5)/sy, iy = Math.floor(y)-by0;
        for (let i = Math.ceil(bx0*sx-0.5); i < (bx0+pw)*sx-0.5; i++) {
          const x = (i+0.5)/sx, ix = Math.floor(x)-bx0, k = (iy*pw+ix)*4;
          if (!data[k+3]) continue;
          const z = data[k], prevX = ix && data[k-1] ? data[k-4] : z;
          const nextX = ix+1 < pw && data[k+7] ? data[k+4] : z;
          const prevY = iy && data[k-4*pw+3] ? data[k-4*pw] : z;
          const nextY = iy+1 < ph && data[k+4*pw+3] ? data[k+4*pw] : z;
          const bumpDiv = kind === 'woven' ? 340 : 140;
          recording.bump(x,y,(prevX-nextX)/bumpDiv,(prevY-nextY)/bumpDiv,opacity,(z/255-0.18)*(kind === 'woven' ? 0.022 : 0.055)*opacity);
        }
      }
    };
    if (recording) recording.withClip(!layerMask && contours.length === 1 ? contours[0] : null, draw, within);
    else draw();
    ctx.save();
    try {
      ctx.globalAlpha *= opacity;
      ctx.globalCompositeOperation = layerMask ? 'source-atop' : BLENDS_IN[opts.blend] ?? opts.blend ?? 'source-over';
      ctx.drawImage(plate,bx0,by0);
    } finally { ctx.restore(); }
  }

  function painter(doc, notes) {
    const W = doc.size?.[0] ?? 1024;
    const H = doc.size?.[1] ?? 768;
    const tile = !!doc.tile;
    const seed = doc.seed ?? 1;
    const random = rng(seed * 2654435761);
    const paper = makePaper(W, H, doc.paper ?? { type: 'none' }, tile, seed);
    const outOfBounds = { n: 0 };
    const { image, cutKey } = createImagePainter(W,H,notes);
    let strokeBuffer;
    let strokeBounds;

    // Ordinary colour-only marks need no relief allocation or alpha readback.
    function depositOptions(item, relief) {
      if (!relief || item.relief === false) return null;
      const spec = typeof item.relief === 'object' && item.relief ? item.relief : {};
      if (!item.relief && item.z == null && item.bevel == null && item.inflate == null && item.height == null) return null;
      return { z: item.z, bevel: item.bevel, inflate: item.inflate ?? item.height,
        roughness: item.roughness, ...spec };
    }

    /** One dab of a tinted tip; wrapped toroidally across all overlapping borders when tiling. */
    function dab(cx, mask, x, y, size, angle, alpha) {
      const s = Math.max(0.5, size);
      const draw = (px, py) => {
        if (strokeBounds) {
          const r = s * Math.SQRT1_2 + 2;
          strokeBounds[0] = Math.min(strokeBounds[0], px - r);
          strokeBounds[1] = Math.min(strokeBounds[1], py - r);
          strokeBounds[2] = Math.max(strokeBounds[2], px + r);
          strokeBounds[3] = Math.max(strokeBounds[3], py + r);
        }
        cx.save();
        cx.globalAlpha = clamp(alpha);
        if (mask) {
          cx.translate(px, py);
          cx.rotate(angle);
          cx.drawImage(mask, -s / 2, -s / 2, s, s);
        } else {
          cx.beginPath();
          cx.arc(px, py, s / 2, 0, Math.PI * 2);
          cx.fill();
        }
        cx.restore();
      };
      if (!tile) {
        draw(x, y);
        return;
      }
      const r = s / 2;
      const wx = ((x % W) + W) % W;
      const wy = ((y % H) + H) % H;
      const kx0 = Math.floor((-r - wx) / W);
      const kx1 = Math.ceil((W + r - wx) / W);
      const ky0 = Math.floor((-r - wy) / H);
      const ky1 = Math.ceil((H + r - wy) / H);
      for (let kx = kx0; kx <= kx1; kx++) {
        const px = wx + kx * W;
        if (px + r <= 0 || px - r >= W) continue;
        for (let ky = ky0; ky <= ky1; ky++) {
          const py = wy + ky * H;
          if (py + r > 0 && py - r < H) draw(px, py);
        }
      }
    }

    /** A tip tinted with a colour, cached per tip and colour. */
    const tinted = new Map();
    function tintedTip(kind, variant, rgb) {
      const key = `${kind}:${variant}:${rgb.join(',')}`;
      if (tinted.has(key)) return tinted.get(key);
      const m = tipMask(kind, variant);
      const c = canvas(TIP, TIP);
      const cx = c.getContext('2d');
      cx.drawImage(m, 0, 0);
      cx.globalCompositeOperation = 'source-in';
      cx.fillStyle = rgbCss(rgb);
      cx.fillRect(0, 0, TIP, TIP);
      tinted.set(key, c);
      return c;
    }

    /**
     * The part of the picture a mark can reach, padded: its passes read and write only there. A texture that
     * tiles is small and wraps, so it is worked whole.
     */
    function boxOf(points, pad) {
      if (tile || !points.length) return { x: 0, y: 0, w: W, h: H, whole: true };
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const p of points) {
        if (!p) continue;
        const x = Number(p.x ?? p[0]);
        const y = Number(p.y ?? p[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
      if (!Number.isFinite(x0) || !Number.isFinite(y0)) return { x: 0, y: 0, w: 1, h: 1, whole: false };
      const bx = clamp(Math.floor(x0 - pad), 0, Math.max(0, W - 1));
      const by = clamp(Math.floor(y0 - pad), 0, Math.max(0, H - 1));
      const ex = clamp(Math.ceil(x1 + pad), bx + 1, W);
      const ey = clamp(Math.ceil(y1 + pad), by + 1, H);
      return { x: bx, y: by, w: Math.max(1, ex - bx), h: Math.max(1, ey - by), whole: bx === 0 && by === 0 && ex === W && ey === H };
    }

    /** Dry media take to the paper's tooth: light pressure only touches the peaks, heavy pressure fills the valleys. */
    function grainPass(buf, amount, box) {
      if (!amount || (paper.kind === 'none' && !doc.paper?.grain)) return;
      const cx = buf.getContext('2d');
      const img = cx.getImageData(box.x, box.y, box.w, box.h);
      const d = img.data;
      const h = paper.height;
      for (let li = 0; li < box.w * box.h; li++) {
        const a = d[li * 4 + 3] / 255;
        if (!a) continue;
        const gi = (box.y + ((li / box.w) | 0)) * W + box.x + (li % box.w);
        // The tooth that pressure reaches: more pigment sits higher; the valleys fill only where it is laid on thick.
        const reach = 1 - a;
        const take = smooth(reach - 0.32 * amount, reach + 0.32 * amount, h[gi] * amount + (1 - amount) * 0.5 + 0.18 * a);
        d[li * 4 + 3] = clamp(a * (0.25 + 0.95 * take) * (1 - 0.35 * amount * (1 - take))) * 255;
      }
      cx.putImageData(img, box.x, box.y);
    }

    /**
     * Watercolour: a wet area with a definite, uneven front; inside it the pigment settles unevenly (blooms), gathers
     * at the front as the water dries back, and sinks into the valleys of the paper (granulation).
     */
    function wetPass(buf, rgb, opts, box) {
      const cx = buf.getContext('2d');
      const img = cx.getImageData(box.x, box.y, box.w, box.h);
      const d = img.data;
      const n = box.w * box.h;
      const raw = new Float32Array(n);
      for (let i = 0; i < n; i++) raw[i] = d[i * 4 + 3] / 255;
      const size = Math.max(4, opts.size ?? 30);
      const wrap = tile && box.whole;
      const soaked = blurAlpha(raw, box.w, box.h, Math.max(1, Math.round(opts.spread ?? size * 0.06)), wrap);
      const front = noise2(seed * 41 + 7);
      const bloomN = noise2(seed * 31 + 11);
      const edges = opts.edges ?? 0.9;
      const gran = (opts.granulation ?? 0.6) * (paper.kind === 'none' ? 0.5 : 1);
      const bloomAmt = opts.bloom ?? 1;
      // Where it is wet: past a threshold, roughened by noise so the front is not a clean outline.
      const wet = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        if (soaked[i] < 0.02) continue;
        const x = box.x + (i % box.w);
        const y = box.y + ((i / box.w) | 0);
        const rough = (fbm(front, x, y, Math.max(6, size * 0.18), 3, W, H, tile) - 0.5) * 0.22;
        wet[i] = smooth(0.15, 0.22, soaked[i] + rough);
      }
      // The front: what is wet against what is wet a little way in.
      const inner = blurAlpha(wet, box.w, box.h, Math.max(2, Math.round(size * 0.07)), wrap);
      for (let i = 0; i < n; i++) {
        const w = wet[i];
        if (w < 0.01) {
          d[i * 4 + 3] = 0;
          continue;
        }
        const x = box.x + (i % box.w);
        const y = box.y + ((i / box.w) | 0);
        const bloom = 1 - bloomAmt * 0.38 + bloomAmt * 0.55 * fbm(bloomN, x, y, Math.max(12, size * 0.9), 3, W, H, tile);
        const rim = clamp((w - inner[i]) * 3.2) * edges;
        const tooth = 1 + gran * 0.55 * (0.55 - paper.height[y * W + x]);
        const load = Math.min(1, 0.55 + 0.45 * soaked[i]);
        d[i * 4] = rgb[0];
        d[i * 4 + 1] = rgb[1];
        d[i * 4 + 2] = rgb[2];
        d[i * 4 + 3] = clamp(w * load * bloom * tooth * (0.62 + 0.75 * rim) * (opts.strength ?? 1)) * 255;
      }
      cx.putImageData(img, box.x, box.y);
    }

    /** A marker's ink pools at the edges of its stroke: the middle a little lighter than the rim. */
    function poolPass(buf, amount, box) {
      const cx = buf.getContext('2d');
      const img = cx.getImageData(box.x, box.y, box.w, box.h);
      const d = img.data;
      const n = box.w * box.h;
      const a = new Float32Array(n);
      for (let i = 0; i < n; i++) a[i] = d[i * 4 + 3] / 255;
      const b = blurAlpha(a, box.w, box.h, 2, tile && box.whole);
      for (let i = 0; i < n; i++) {
        if (!a[i]) continue;
        const rim = clamp((a[i] - b[i]) * 5);
        d[i * 4 + 3] = clamp(a[i] * (1 - amount + amount * rim)) * 255;
      }
      cx.putImageData(img, box.x, box.y);
    }


    /** The dabs of one stroke, into a buffer: its medium's tip, pressure, taper, tremor and hairs. */
    function marks(bx, item, m, rgb, size, pts) {
      const isRuled = pts.length === 2 || item.smooth === false || item.curve === false;
      const taper = item.taper ?? m.taper ?? 0;
      const wobbleSeed = Math.floor(random() * 1e6);
      const wob = (item.wobble ?? m.wobble ?? 0) * (isRuled ? 0.2 : 1);
      const pressureAt = (t, p) => {
        const ends = taper ? Math.min(1, t / taper, (1 - t) / taper) : 1;
        return clamp(p * (taper ? 0.35 + 0.65 * Math.sqrt(clamp(ends)) : 1));
      };
      if (m.hairs) {
        const path = resample(pts, Math.max(0.5, size * 0.04), !!item.closed, item.smooth !== false);
        const hairs = item.hairs ?? m.hairs;
        for (let k = 0; k < hairs; k++) {
          const across = (k / (hairs - 1) - 0.5) * (m.hairSpread ?? 1);
          // Outer hairs leave the paper first when the pressure drops; some run dry along the stroke.
          const reach = Math.abs(across) * 2;
          const strength = 1 - (m.hairVary ?? 0.2) * random();
          const dryAt = 0.55 + random() * 0.9;
          const width = Math.max(0.7, (size / hairs) * (1.6 + random() * 1.2));
          const col = m.colourVary ? rgb.map((c, j) => (j < 3 ? clamp(c + (random() - 0.5) * m.colourVary, 0, 255) : c)) : rgb;
          const mask = tintedTip('hard', 0, col.map((c) => Math.round(c / 4) * 4));
          const wiggle = (random() - 0.5) * 0.12;
          for (let i = 0; i < path.length; i++) {
            const q = path[i];
            const t = i / Math.max(1, path.length - 1);
            const pr = pressureAt(t, q.p);
            if (pr < reach * 0.85) continue;
            const spread = size * (0.45 + 0.55 * pr);
            const off = (across + wiggle * Math.sin(t * 9 + k)) * spread;
            const nx = -Math.sin(q.angle);
            const ny = Math.cos(q.angle);
            const fade = t > dryAt ? clamp(1 - (t - dryAt) * 3) : 1;
            dab(bx, mask, q.x + nx * off, q.y + ny * off, width, q.angle, m.flow * strength * fade * smooth(reach * 0.85, reach * 0.85 + 0.15, pr));
          }
        }
      } else {
        const step = Math.max(0.35, size * m.spacing);
        const path = resample(pts, step, !!item.closed, item.smooth !== false);
        const total = path.length;
        // A hand drifts a fraction of a pixel to either side of where it means to go.
        const tremor = (item.tremor ?? m.tremor ?? 0) * (isRuled ? 0.15 : 1);
        const dryAmt = Math.max(m.dryBrush ?? 0, clamp(Number(item.broken ?? item.dryBrush ?? 0), 0, 1));
        const wobble = wob || tremor || dryAmt > 0.01 ? noise2(wobbleSeed) : null;
        const variants = m.variants ?? 1;
        const tint = rgb.map((c) => Math.round(c / 4) * 4);
        const tips = Array.from({ length: variants }, (_, v) => tintedTip(m.tip, v, tint));
        if (m === MEDIA.ink) bx.fillStyle = rgbCss(tint);
        let along = 0;
        for (let i = 0; i < total; i++) {
          const q = path[i];
          const t = i / Math.max(1, total - 1);
          along += step;
          const pr = pressureAt(t, q.p);
          // The width breathes a little along the stroke, as a hand never holds it quite still.
          const breathe = wob ? 1 + wob * 2 * (wobble(along / Math.max(8, size * 3), 0.5) - 0.5) : 1;
          const s = size * (1 - m.sizeP + m.sizeP * pr) * breathe * (m.jitter ? 1 + (random() - 0.5) * m.jitter * 2 : 1);
          const jx = m.jitter ? (random() - 0.5) * size * m.jitter : 0;
          const jy = m.jitter ? (random() - 0.5) * size * m.jitter : 0;
          const angle = m.fixedAngle ?? (m.tip === 'flat' ? q.angle + Math.PI / 2 : random() * Math.PI * 2);
          const v = variants > 1 ? Math.floor(random() * variants) : 0;
          // A subpixel bitmap tip can miss the pixel centre entirely. Cover its circular footprint instead.
          const mask = m === MEDIA.ink && s < 1.25 ? null : tips[v];
          let flow = m.flat ? 1 : m.flow * (0.4 + 0.6 * pr);
          // A brush pen dragged light and fast breaks up: the ink skips across the paper.
          if (dryAmt > 0.01) {
            const skip = smooth(0.32, 0.72, wobble(along / Math.max(5, size * 2.2), 3.1));
            flow *= 1 - dryAmt * (m.dryBrush ? smooth(0.25, 0.75, 1 - pr) : 0.78) * skip;
            if (flow <= 0.03) continue;
          }
          const drift = tremor ? (wobble(along / 24, 7.7) - 0.5) * 2 * tremor * Math.max(1, Math.sqrt(size)) : 0;
          dab(bx, mask, q.x + jx - Math.sin(q.angle) * drift, q.y + jy + Math.cos(q.angle) * drift, s, angle, flow);
        }
      }
    }

    /**
     * One stroke of a medium into its own buffer, then onto the layer. Hair brushes (gouache, oil) paint each hair
     * as its own line along the stroke, offset across its width: streaks come from the hairs, never from stamping.
     */
    function stroke(layer, item, composite = null) {
      const name = item.stroke ?? item.brush ?? 'pencil';
      const m = MEDIA[name];
      if (!m) {
        notes.push(`No brush "${name}"; known: ${Object.keys(MEDIA).join(', ')}.`);
        return;
      }
      let rgb = parseColor(item.color ?? '#222');
      const size = Math.max(0.5, Number(item.size ?? item.width ?? (m.wet ? 30 : m.tip === 'grain' ? 3 : 6)));
      const opacity = item.opacity ?? 1;
      const pts = item.points ?? [];
      if (!pts.length) return;
      // Color-trace (`色トレス`): harmonize dark outlines toward a rich darkened hue of the underlying painted surface
      const traceAmt = item.autoTrace === true ? 0.58 : clamp(Number(item.autoTrace ?? item.colorTrace ?? 0), 0, 1);
      if (traceAmt > 0.01) {
        const mid = pts[pts.length >> 1];
        const sx = clamp(Math.round(Number(mid?.[0]) || 0), 0, W - 1);
        const sy = clamp(Math.round(Number(mid?.[1]) || 0), 0, H - 1);
        let sample = layer.getContext('2d').getImageData(sx, sy, 1, 1).data;
        if (sample[3] < 40 && composite) sample = composite.getContext('2d').getImageData(sx, sy, 1, 1).data;
        if (sample[3] >= 40) {
          const [sh, ss, sl] = rgbToHsl(sample[0], sample[1], sample[2]);
          const traced = hslToRgb((sh + 0.985) % 1, clamp(ss * 1.18 + 0.06, 0, 0.85), clamp(sl * 0.42, 0.06, 0.34));
          rgb = mixRgb(rgb, traced, traceAmt);
        }
      }
      if (!item.generated && !tile) for (const p of pts) if (p[0] < -size || p[1] < -size || p[0] > W + size || p[1] > H + size) outOfBounds.n++;
      if (pts.length >= 2 && (item.taper || item.broken || item.light != null || item.dry)) {
        const lx = layer.getContext('2d');
        lx.save();
        try {
          lx.globalCompositeOperation = BLENDS_IN[item.blend] ?? item.blend ?? m.blend;
          if (item.clip) clipTo(lx, item.clip);
          const nib = { ...item, color: rgb, width: size, opacity, seed: item.seed ?? seed };
          if (!tile) return inkRibbon(lx,pts,nib);
          const [x0,y0,x1,y1] = bounds(pts);
          for (let y=Math.ceil((-size-y1)/H); y<=Math.floor((H+size-y0)/H); y++)
            for (let x=Math.ceil((-size-x1)/W); x<=Math.floor((W+size-x0)/W); x++) {
              lx.save(); lx.translate(x*W,y*H); inkRibbon(lx,pts,nib); lx.restore();
            }
        } finally { lx.restore(); }
        return;
      }
      const buf = strokeBuffer ??= canvas(W, H);
      const bx = buf.getContext('2d', { willReadFrequently: true });
      bx.clearRect(0, 0, W, H);
      const box = boxOf(pts, size * 1.5 + (m.wet ? (item.spread ?? size * 0.06) * 4 + size * 0.5 : 0) + 6);
      // A wash or pooled edge can write the whole processing box. A rotated dab can extend past it.
      const ink = [box.x, box.y, box.x + box.w, box.y + box.h];
      strokeBounds = ink;
      try { marks(bx, item, m, rgb, size, pts); } finally { strokeBounds = null; }
      if (m.wet) wetPass(buf, rgb, { size, spread: item.spread, edges: item.edges, granulation: item.granulation }, box);
      else if (m.dry) grainPass(buf, m.dry * (item.grain ?? 1), box);
      if (m.pool) poolPass(buf, m.pool, box);
      const lx = layer.getContext('2d');
      lx.save();
      // A marker stroke is flat in itself: it was drawn at full strength and is laid down at the marker's flow.
      lx.globalAlpha = clamp(opacity * (m.flat ? m.flow / (1 - (m.pool ?? 0) * 0.6) : 1));
      lx.globalCompositeOperation = BLENDS_IN[item.blend] ?? item.blend ?? m.blend;
      if (item.clip) clipTo(lx, item.clip);
      const x = Math.max(0, Math.floor(ink[0])), y = Math.max(0, Math.floor(ink[1]));
      const w = Math.min(W, Math.ceil(ink[2])) - x, h = Math.min(H, Math.ceil(ink[3])) - y;
      if (w > 0 && h > 0) lx.drawImage(buf, x, y, w, h, x, y, w, h);
      else lx.drawImage(buf, 0, 0);
      lx.restore();
    }


    function clipTo(cx, region) {
      cx.beginPath();
      region.forEach((p, i) => (i ? cx.lineTo(p[0], p[1]) : cx.moveTo(p[0], p[1])));
      cx.closePath();
      cx.clip();
    }

    const dirOf = paintDirection;

    function bounds(region) {
      if (!Array.isArray(region) || !region.length) return [0, 0, W, H];
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const p of region) {
        const x = Number(p?.[0]);
        const y = Number(p?.[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          if (x < x0) x0 = x;
          if (y < y0) y0 = y;
          if (x > x1) x1 = x;
          if (y > y1) y1 = y;
        }
      }
      return Number.isFinite(x0) ? [x0, y0, x1, y1] : [0, 0, W, H];
    }

    function inside(region, x, y) {
      let hit = false;
      for (let i = 0, j = region.length - 1; i < region.length; j = i++) {
        const [xi, yi] = region[i];
        const [xj, yj] = region[j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
      }
      return hit;
    }

    const full = [
      [0, 0],
      [W, 0],
      [W, H],
      [0, H],
    ];

    /** Where the line through (ox, oy) along (ux, uy) is inside the region, as [t0, t1] spans along it. */
    function spans(region, ox, oy, ux, uy) {
      const ts = [];
      for (let i = 0, j = region.length - 1; i < region.length; j = i++) {
        const [ax, ay] = region[j];
        const ex = region[i][0] - ax;
        const ey = region[i][1] - ay;
        const den = ux * ey - uy * ex;
        if (Math.abs(den) < 1e-9) continue;
        const t = ((ax - ox) * ey - (ay - oy) * ex) / den;
        const s = ((ax - ox) * uy - (ay - oy) * ux) / den;
        if (s >= 0 && s < 1) ts.push(t);
      }
      ts.sort((p, q) => p - q);
      const out = [];
      for (let k = 0; k + 1 < ts.length; k += 2) out.push([ts[k], ts[k + 1]]);
      return out;
    }

    /**
     * Fills make the marks a hand makes to cover an area. Hatching is ruled by eye: each line its own weight, a
     * degree or two off, slightly bowed, heavier in the middle, its ends short of the edge or a little past it,
     * now and then one left out. Scribbles go back and forth row by row; stipple is even; splatter comes in all
     * sizes with satellites; a wash is one wet area.
     */
    function fill(layer, item, relief = null) {
      const kind = item.fill;
      if (!relief && item.relief !== false && (item.relief || item.z != null || item.inflate != null || item.bevel != null || item.height != null) && typeof reliefOf === 'function') relief = reliefOf(layer);
      const region = item.region ?? full;
      const contours = item.contours ?? [region];
      const points = item.contours ? contours.flat() : region;
      const [x0, y0, x1, y1] = bounds(points);
      const rule = item.fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
      const outline = () => {
        const path = new Path2D();
        for (const contour of contours) {
          contour.forEach(([x, y], i) => i ? path.lineTo(x, y) : path.moveTo(x, y));
          path.closePath();
        }
        return path;
      };
      const dep = depositOptions(item, relief);
      if (dep && (item.opacity ?? 1) > 0) {
        const spec = { z: dep.z ?? 0, inflate: dep.inflate ?? 0.32, bevel: dep.bevel ?? 16, roughness: dep.roughness ?? 0.68 };
        if (contours.length === 1) relief.poly(contours[0], spec);
        else if (contours.length) {
          // Paired out-and-back bridges cancel in the scanline fill, leaving the bevel
          // distance field around both the outer rims and the punched-out holes.
          const path = outline(), cx = layer.getContext('2d'), rings = contours.filter(c => c.length >= 3);
          if (rings.length) {
            const loop = rings.flatMap(c => [...c, c[0], rings[0][0]]);
            relief.withClip(null, () => relief.poly(loop, spec), (x,y) => cx.isPointInPath(path,x,y,rule));
            if (rule === 'nonzero') relief.withClip(null, () => rings.forEach(c => relief.poly(c,spec)),
              (x,y) => cx.isPointInPath(path,x,y,rule) && !cx.isPointInPath(path,x,y,'evenodd'));
          }
        }
      }
      if (kind === 'cloud' || (item.cloud && typeof item.cloud === 'object')) {
        const cOpts = item.cloud && typeof item.cloud === 'object' ? { ...item, ...item.cloud } : item;
        return fx.cloud(layer, { ...cOpts, cloudShape: true, region: item.region ?? cOpts.region });
      }
      if (item.contours && kind !== 'flat') {
        // Generate one continuous pattern in document coordinates, clipped to the painted islands and holes.
        const cx = layer.getContext('2d');
        cx.save();
        cx.clip(outline(), rule);
        try {
          const box = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
          fill(layer, { ...item, contours: undefined, region: box, relief: false });
        } finally { cx.restore(); }
        return;
      }
      const cx0 = (x0 + x1) / 2;
      const cy0 = (y0 + y1) / 2;
      const brush = item.brush ?? (kind === 'wash' ? 'watercolor' : kind === 'stipple' ? 'pen' : kind === 'splatter' ? 'ink' : 'pencil');
      const base = { ...item, stroke: brush, generated: true, relief: false };
      delete base.fill;
      delete base.region;
      delete base.clip;
      const lines = [];
      const press = item.pressure ?? 0.6;
      switch (kind) {
        case 'hatch':
        case 'crosshatch': {
          const a0 = item.angle ?? 45;
          const angles = kind === 'crosshatch' ? [a0, a0 + (item.cross ?? 90)] : [a0];
          const spacing = Math.max(1.5, item.spacing ?? 8);
          if (tile && !item.region) {
            // Hand-length strokes on a jittered torus lattice wrap seamlessly without lining tapers up along x=0 or y=0.
            const segLen = Math.max(spacing * 4, Math.min(Math.min(W, H) * 0.45, spacing * 9));
            const skip = item.skip ?? 0.05;
            const target = Math.max(4, Math.round(((1 - skip) * W * H) / (spacing * segLen)));
            const nx = Math.max(2, Math.round(Math.sqrt((target * W) / H)));
            const ny = Math.max(2, Math.round(target / nx));
            for (const deg of angles) {
              for (let iy = 0; iy < ny; iy++) {
                for (let ix = 0; ix < nx; ix++) {
                  const mx = ((ix + random()) * W) / nx;
                  const my = ((iy + random()) * H) / ny;
                  const a = ((deg + (random() - 0.5) * (item.angleJitter ?? 3)) * Math.PI) / 180;
                  const ux = Math.cos(a);
                  const uy = Math.sin(a);
                  const half = segLen * (0.4 + 0.25 * random());
                  const pr = press * (0.55 + random() * 0.7);
                  const bow = (random() - 0.5) * spacing * 0.35;
                  const steps = Math.max(3, Math.round((half * 2) / 28));
                  const pts = [];
                  for (let k = 0; k <= steps; k++) {
                    const u = k / steps;
                    const t = -half + half * 2 * u;
                    const bulge = Math.sin(Math.PI * u) * bow;
                    pts.push([mx + ux * t - uy * bulge, my + uy * t + ux * bulge, pr * (0.8 + 0.35 * Math.sin(Math.PI * u))]);
                  }
                  lines.push(pts);
                }
              }
            }
            break;
          }
          const reach = Math.hypot(x1 - x0, y1 - y0) / 2 + spacing;
          for (const deg of angles) {
            for (let o = -reach; o <= reach; o += spacing * (0.8 + random() * 0.4)) {
              if (random() < (item.skip ?? 0.05)) continue;
              const a = ((deg + (random() - 0.5) * (item.angleJitter ?? 3)) * Math.PI) / 180;
              const ux = Math.cos(a);
              const uy = Math.sin(a);
              const ox = cx0 - uy * o;
              const oy = cy0 + ux * o;
              for (const [t0, t1] of spans(region, ox, oy, ux, uy)) {
                const len = t1 - t0;
                if (len < spacing * 0.6) continue;
                const s0 = t0 + len * 0.07 * random() - spacing * 0.25 * random();
                const s1 = t1 - len * 0.07 * random() + spacing * 0.25 * random();
                const pr = press * (0.55 + random() * 0.7);
                const bow = (random() - 0.5) * spacing * 0.4;
                const steps = Math.max(3, Math.round((s1 - s0) / 36));
                const pts = [];
                for (let k = 0; k <= steps; k++) {
                  const u = k / steps;
                  const t = s0 + (s1 - s0) * u;
                  const bulge = Math.sin(Math.PI * u) * bow;
                  pts.push([ox + ux * t - uy * bulge, oy + uy * t + ux * bulge, pr * (0.8 + 0.35 * Math.sin(Math.PI * u))]);
                }
                lines.push(pts);
              }
            }
          }
          break;
        }
        case 'scribble': {
          // Rows along the angle, walked back and forth in one line with rounded turns; the pen lifts every few rows.
          const a = ((item.angle ?? 15) * Math.PI) / 180;
          const ux = Math.cos(a);
          const uy = Math.sin(a);
          const gap = Math.max(1.5, (item.spacing ?? (item.size ?? 3) * 2.4) / (item.density ?? 1));
          const n = noise2(seed * 17 + 3);
          if (tile && !item.region) {
            const pw = W / 3;
            const ph = H / 3;
            for (let py = 0; py < 3; py++) {
              for (let px = 0; px < 3; px++) {
                const bx0 = ((px + random() * 0.8) * W) / 3;
                const by0 = ((py + random() * 0.8) * H) / 3;
                const patch = [[bx0, by0], [bx0 + pw, by0], [bx0 + pw, by0 + ph], [bx0, by0 + ph]];
                const pcx = bx0 + pw / 2;
                const pcy = by0 + ph / 2;
                const prch = Math.hypot(pw, ph) / 2 + gap;
                let pts = [];
                let forward = true;
                for (let o = -prch; o <= prch; o += gap * (0.75 + random() * 0.5)) {
                  const sp = spans(patch, pcx - uy * o, pcy + ux * o, ux, uy);
                  if (!sp.length) continue;
                  const [t0, t1] = sp[0];
                  const ends = forward ? [t0, t1] : [t1, t0];
                  const steps = Math.max(3, Math.round(Math.abs(t1 - t0) / 14));
                  for (let k = 0; k <= steps; k++) {
                    const t = ends[0] + ((ends[1] - ends[0]) * k) / steps;
                    const wob = (n((pcx + t) / 20, (pcy + o) / 20) - 0.5) * gap * 0.9;
                    pts.push([pcx - uy * o + ux * t - uy * wob, pcy + ux * o + uy * t + ux * wob, press * (0.7 + 0.5 * n(t / 30, o / 13))]);
                  }
                  forward = !forward;
                }
                if (pts.length) lines.push(pts);
              }
            }
            break;
          }
          const reach = Math.hypot(x1 - x0, y1 - y0) / 2 + gap;
          let pts = [];
          let forward = true;
          let row = 0;
          for (let o = -reach; o <= reach; o += gap * (0.75 + random() * 0.5)) {
            const ox = cx0 - uy * o;
            const oy = cy0 + ux * o;
            const sp = spans(region, ox, oy, ux, uy);
            if (!sp.length) continue;
            const [t0, t1] = sp[Math.floor(random() * sp.length)];
            const ends = forward ? [t0, t1] : [t1, t0];
            const steps = Math.max(3, Math.round(Math.abs(t1 - t0) / 14));
            for (let k = 0; k <= steps; k++) {
              const t = ends[0] + ((ends[1] - ends[0]) * k) / steps;
              const wob = (n(t / 20, o / 20) - 0.5) * gap * 0.9;
              pts.push([ox + ux * t - uy * wob, oy + uy * t + ux * wob, press * (0.7 + 0.5 * n(t / 30, o / 13))]);
            }
            forward = !forward;
            if (++row % (3 + Math.floor(random() * 4)) === 0 && pts.length) {
              lines.push(pts);
              pts = [];
            }
          }
          if (pts.length) lines.push(pts);
          break;
        }
        case 'stipple': {
          // A jittered grid keeps the dots even, the way a patient hand spaces them.
          const cell = Math.max(2, (item.spacing ?? 9) / Math.sqrt(item.density ?? 1));
          const cellX = tile && !item.region ? W / Math.max(1, Math.round(W / cell)) : cell;
          const cellY = tile && !item.region ? H / Math.max(1, Math.round(H / cell)) : cell;
          for (let y = y0; y < y1 - 1e-6; y += cellY) {
            for (let x = x0; x < x1 - 1e-6; x += cellX) {
              const px = x + random() * cellX;
              const py = y + random() * cellY;
              if (!tile && !inside(region, px, py)) continue;
              if (tile && item.region && !inside(region, px, py)) continue;
              stroke(layer, { ...base, size: (item.size ?? 2) * (0.7 + random() * 0.6), points: [[px, py, 0.9]], taper: 0 });
            }
          }
          return;
        }
        case 'splatter': {
          const count = Math.max(1, Math.round(((item.density ?? 1) * ((x1 - x0) * (y1 - y0))) / 1400));
          const big = item.size ?? 6;
          for (let k = 0; k < count; k++) {
            const x = x0 + (x1 - x0) * random();
            const y = y0 + (y1 - y0) * random();
            if (!inside(region, x, y)) continue;
            // Most drops are small; a big one is a few blots run together, with satellites flung past it.
            const size = big * (0.15 + 2.2 * Math.pow(random(), 3));
            const blots = size > big * 0.6 ? 3 : 1;
            for (let b = 0; b < blots; b++) {
              const r = size * 0.25 * b;
              const ang = random() * Math.PI * 2;
              stroke(layer, { ...base, size: size * (1 - 0.2 * b), points: [[x + Math.cos(ang) * r, y + Math.sin(ang) * r, 0.95]], taper: 0 });
            }
            if (size > big * 0.9) {
              const dir = random() * Math.PI * 2;
              for (let s = 0; s < 2 + Math.floor(random() * 4); s++) {
                const dist = size * (1 + random() * 2.2);
                const ang = dir + (random() - 0.5) * 0.9;
                stroke(layer, { ...base, size: Math.max(0.8, size * (0.08 + random() * 0.18)), points: [[x + Math.cos(ang) * dist, y + Math.sin(ang) * dist, 0.9]], taper: 0 });
              }
              if (random() < 0.4) {
                const len = size * (1.5 + random() * 2);
                stroke(layer, { ...base, size: size * 0.35, taper: 0.9, points: [[x, y, 0.9], [x + Math.cos(dir) * len, y + Math.sin(dir) * len, 0.15]] });
              }
            }
          }
          return;
        }
        case 'flat': {
          // Paint laid flat and opaque (gouache, a card, a cut-paper shape): one colour, its edge a little uneven,
          // the paper's tooth faintly in it.
          const path = outline();
          // Twice the area over the perimeter measures thickness even for a long diagonal leaf.
          // At or below 6.5 px the 3-pass edge blur can erase the mark. Leave those edges antialiased.
          const fine = (item.rough ?? 0.6) ? contours.filter((p) => {
            let twiceArea = 0, perimeter = 0;
            for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
              twiceArea += p[j][0] * p[i][1] - p[i][0] * p[j][1];
              perimeter += Math.hypot(p[i][0] - p[j][0], p[i][1] - p[j][1]);
            }
            return Math.abs(twiceArea) <= 6.5 * perimeter;
          }) : [];
          const gObjPre = item.grad && typeof item.grad === 'object' ? item.grad : {};
          const stListPre = Array.isArray(gObjPre.stops) ? gObjPre.stops : Array.isArray(item.stops) ? item.stops : null;
          const firstStopCol = stListPre && stListPre.length
            ? (Array.isArray(stListPre[0]) ? (typeof stListPre[0][0] === 'number' ? stListPre[0][1] : stListPre[0][0]) : (stListPre[0]?.color ?? stListPre[0]))
            : null;
          const baseRgb = parseColor(item.color ?? firstStopCol ?? '#f4ecdd');
          const color = rgbCss(baseRgb, baseRgb[3] ?? 1);
          const rawToColPre = gObjPre.toColor ?? gObjPre.color2 ?? (typeof gObjPre.to === 'string' ? gObjPre.to : null) ?? (typeof item.to === 'string' ? item.to : null);
          const toRgbPre = rawToColPre ? parseColor(rawToColPre) : null;
          const hasTranslucentStop = (baseRgb[3] ?? 1) < 0.96
            || (toRgbPre && (toRgbPre[3] ?? 1) < 0.96)
            || Boolean(stListPre && stListPre.some((st) => {
              const rc = Array.isArray(st) ? (typeof st[0] === 'number' ? st[1] : st[0]) : (st?.color ?? st);
              return (parseColor(rc ?? '#000')[3] ?? 1) < 0.96;
            }));
          const rough = (hasTranslucentStop || fine.length === contours.length) ? 0 : (item.rough ?? 0.6);
          const shapeW = Math.max(0, x1 - x0), shapeH = Math.max(0, y1 - y0);
          const autoHandPainted = !doc.pixel && Boolean(item._studio) && !hasTranslucentStop && item.mura === undefined && !item.crisp && Math.min(shapeW, shapeH) >= 18 && (shapeW * shapeH) < W * H * 0.70 && (item.opacity ?? 1) >= 0.45;
          const mura = clamp(Number(item.mura ?? (autoHandPainted ? 0.055 : 0)), 0, 1);
          const bristles = clamp(Number(item.bristles ?? 0), 0, 1);
          const edgePool = clamp(Number(item.edgePool ?? item.watercolorEdge ?? (autoHandPainted ? 0.13 : 0)), 0, 1);
          const softSpec = item.softEdge ?? item.lostEdge;
          const softPx = typeof softSpec === 'number' ? Math.max(0, softSpec) : softSpec && typeof softSpec === 'object' ? Math.max(0, Number(softSpec.px ?? softSpec.radius ?? 8)) : 0;
          const hasGrad = Boolean(item.to || item.grad || item.radial || (stListPre && stListPre.length >= 2));
          const innerSpec = item.innerShadow ?? (item.ao ? { strength: Number(item.ao === true ? 0.42 : item.ao), blur: 10, dy: 6 } : null);
          const rimSpec = item.rim && item.rim !== false ? (typeof item.rim === 'string' ? { color: item.rim } : item.rim === true ? {} : item.rim) : null;
          const matSpec = item.material && item.material !== false
            ? (typeof item.material === 'string' ? { kind: item.material } : item.material)
            : null;
          const hasBrushFx = mura > 0.005 || bristles > 0.005 || edgePool > 0.005 || softPx > 0.5 || Boolean(rimSpec) || Boolean(matSpec);
          const lx = layer.getContext('2d');
          const stopCss = (raw) => {
            const pc = parseColor(raw ?? baseRgb);
            return rgbCss(pc, pc[3] ?? 1);
          };
          const makeFillStyle = (ctx2d) => {
            if (!hasGrad) return color;
            const gObj = gObjPre;
            const radSpec = item.radial ?? gObj.radial;
            let gr;
            if (Array.isArray(radSpec) && radSpec.length >= 3) {
              if (radSpec.length >= 6) {
                gr = ctx2d.createRadialGradient(Number(radSpec[0]), Number(radSpec[1]), Math.max(0, Number(radSpec[2])), Number(radSpec[3]), Number(radSpec[4]), Math.max(1, Number(radSpec[5])));
              } else {
                gr = ctx2d.createRadialGradient(Number(radSpec[0]), Number(radSpec[1]), 0, Number(radSpec[0]), Number(radSpec[1]), Math.max(1, Number(radSpec[2])));
              }
            } else {
              const fPt = gObj.from ?? item.from;
              const tPt = gObj.to ?? item.to;
              const hasFPt = Array.isArray(fPt) && fPt.length >= 2;
              const hasTPt = Array.isArray(tPt) && tPt.length >= 2;
              let gx0, gy0, gx1, gy1;
              if (hasFPt || hasTPt) {
                [gx0, gy0] = hasFPt ? [Number(fPt[0]), Number(fPt[1])] : [cx0, y0];
                [gx1, gy1] = hasTPt ? [Number(tPt[0]), Number(tPt[1])] : [cx0, y1];
              } else {
                const [dux, duy] = dirOf(gObj.dir ?? gObj.direction ?? gObj.angle ?? item.gradDir ?? item.dir ?? item.angle ?? 'down', [0, 1]);
                const hw = Math.max(1, Math.abs(dux) * (x1 - x0) * 0.5 + Math.abs(duy) * (y1 - y0) * 0.5);
                gx0 = cx0 - dux * hw; gy0 = cy0 - duy * hw;
                gx1 = cx0 + dux * hw; gy1 = cy0 + duy * hw;
              }
              if (!Number.isFinite(gx0) || !Number.isFinite(gy0) || !Number.isFinite(gx1) || !Number.isFinite(gy1)) {
                gx0 = cx0; gy0 = y0; gx1 = cx0; gy1 = y0 + Math.max(1, y1 - y0);
              } else if (Math.hypot(gx1 - gx0, gy1 - gy0) < 1e-2) {
                gy1 = gy0 + Math.max(1, y1 - y0);
              }
              gr = ctx2d.createLinearGradient(gx0, gy0, gx1, gy1);
            }
            const stList = stListPre;
            if (stList && stList.length >= 2) {
              stList.forEach((st, idx) => {
                if (Array.isArray(st) && st.length === 2 && typeof st[0] === 'number') gr.addColorStop(clamp(st[0]), stopCss(st[1]));
                else if (Array.isArray(st) && st.length === 2 && typeof st[1] === 'number') gr.addColorStop(clamp(st[1]), stopCss(st[0]));
                else if (st && typeof st === 'object' && !Array.isArray(st)) gr.addColorStop(clamp(Number(st.at ?? st.offset ?? idx / (stList.length - 1))), stopCss(st.color ?? baseRgb));
                else gr.addColorStop(idx / (stList.length - 1), stopCss(st));
              });
            } else {
              const c2 = toRgbPre ?? baseRgb;
              const [h1, s1, l1] = rgbToHsl(baseRgb[0], baseRgb[1], baseRgb[2]);
              const [h2, s2, l2] = rgbToHsl(c2[0], c2[1], c2[2]);
              let dh = h2 - h1;
              if (dh > 0.5) dh -= 1; else if (dh < -0.5) dh += 1;
              const midH = s1 < 0.04 ? h2 : s2 < 0.04 ? h1 : (h1 + dh * 0.5 + 1) % 1;
              const midS = clamp(((s1 + s2) * 0.5) * 1.07);
              const midL = clamp((l1 + l2) * 0.5);
              const a1 = baseRgb[3] ?? 1, a2 = c2[3] ?? 1;
              gr.addColorStop(0, rgbCss(baseRgb, a1));
              gr.addColorStop(0.5, rgbCss(hslToRgb(midH, midS, midL), (a1 + a2) * 0.5));
              gr.addColorStop(1, rgbCss(c2, a2));
            }
            return gr;
          };
          if (!rough && !hasBrushFx && !innerSpec && (item.grain === 0 || paper.kind === 'none' && !doc.paper?.grain) && (!item.blend || item.blend === 'source-over')) {
            lx.save();
            lx.fillStyle = makeFillStyle(lx);
            lx.globalAlpha = clamp(item.opacity ?? 1);
            lx.fill(path, rule);
            lx.restore();
            return;
          }
          const buf = canvas(W, H);
          const bx = buf.getContext('2d');
          bx.fillStyle = makeFillStyle(bx);
          bx.fill(path, rule);
          const box = boxOf(points, Math.ceil(Math.max(10, softPx * 2 + 8)));
          if (rough) {
            const img = bx.getImageData(box.x, box.y, box.w, box.h);
            const d = img.data;
            const n = box.w * box.h;
            const a = new Float32Array(n);
            for (let i = 0; i < n; i++) a[i] = d[i * 4 + 3] / 255;
            const soft = blurAlpha(a, box.w, box.h, 2, tile && box.whole);
            // Mixed-size paths share one winding mask. Keep the original alpha around their fine contours.
            for (const p of fine) {
              const [left, top, right, bottom] = bounds(p);
              const start = Math.max(0, Math.floor(left) - 6 - box.x), end = Math.min(box.w, Math.ceil(right) + 6 - box.x);
              if (start >= end) continue;
              for (let y = Math.max(0, Math.floor(top) - 6 - box.y); y < Math.min(box.h, Math.ceil(bottom) + 6 - box.y); y++)
                soft.fill(0, y * box.w + start, y * box.w + end);
            }
            const edgeN = noise2(seed * 53 + 9);
            for (let i = 0; i < n; i++) {
              if (soft[i] <= 0 || soft[i] >= 1) continue;
              const x = box.x + (i % box.w);
              const y = box.y + ((i / box.w) | 0);
              d[i * 4 + 3] = smooth(0.4, 0.6, soft[i] + (fbm(edgeN, x, y, 5, 2, W, H, tile) - 0.5) * 0.5 * rough) * 255;
            }
            bx.putImageData(img, box.x, box.y);
          }
          if (hasBrushFx && box.w >= 2 && box.h >= 2) {
            const img = bx.getImageData(box.x, box.y, box.w, box.h);
            const d = img.data;
            const nPx = box.w * box.h;
            const aOrig = new Float32Array(nPx);
            for (let i = 0; i < nPx; i++) aOrig[i] = d[i * 4 + 3] / 255;
            const aBlurPool = edgePool > 0.005 ? blurAlpha(aOrig, box.w, box.h, 2.5, false) : null;
            const aBlurSoft = softPx > 0.5 ? blurAlpha(aOrig, box.w, box.h, Math.min(24, softPx), false) : null;
            const rimW = rimSpec ? clamp(Number(rimSpec.width ?? 2.6), 1, 10) : 0;
            const aBlurRim = rimSpec ? blurAlpha(aOrig, box.w, box.h, Math.max(1.2, rimW), false) : null;
            const rimRgb = rimSpec ? parseColor(rimSpec.color ?? '#fff2d2') : null;
            const rimStr = rimSpec ? clamp(Number(rimSpec.strength ?? 0.68), 0, 1.2) : 0;
            const rimPt = rimSpec && Array.isArray(rimSpec.light) && rimSpec.light.length >= 2 ? rimSpec.light.map(Number) : null;
            const rimDir = rimSpec && !rimPt ? dirOf(rimSpec.dir ?? rimSpec.light ?? -55, [-0.55, -0.83]) : null;
            const softDir = softSpec && typeof softSpec === 'object' && softSpec.dir !== undefined ? dirOf(softSpec.dir, [0, 1]) : null;
            const bAngle = ((Number(item.brushDir ?? item.angle ?? -28)) * Math.PI) / 180;
            const bux = Math.cos(bAngle), buy = Math.sin(bAngle);
            const nMura = noise2((Number(item.seed ?? seed) * 71 + 13) >>> 0);
            const span = Math.max(24, Math.min(box.w, box.h));
            const mScale = clamp(span * 0.42, 22, 110);
            const [bh, bs, bl] = rgbToHsl(baseRgb[0], baseRgb[1], baseRgb[2]);
            const poolRgb = hslToRgb((bh + 0.992) % 1, clamp(bs * 1.24 + 0.08), clamp(bl * 0.72));

            // Optional perspective-aware painterly architectural/organic surface material (`stone`, `brick`, `tile`, `slate`, `wood`, `cobble`, `plaster`, `fabric`)
            let matKind = null, matStr = 0, matWeather = 0.45, matScale = 18, matGrout = null, matLightPt = null, matLightDir = [-0.5, -0.85];
            let invH = null, matCols = 6, matRows = 6;
            if (matSpec && matSpec.kind) {
              matKind = String(matSpec.kind).toLowerCase();
              matStr = clamp(Number(matSpec.strength ?? 0.68), 0.05, 1.2);
              matWeather = clamp(Number(matSpec.weather ?? 0.48), 0, 1);
              matScale = Math.max(4, Number(matSpec.scale ?? (matKind === 'brick' || matKind === 'cobble' ? 14 : matKind === 'tile' || matKind === 'slate' ? 16 : 22)));
              matGrout = matSpec.grout ? parseColor(matSpec.grout) : hslToRgb((bh + 0.99) % 1, clamp(bs * 0.95), clamp(bl * 0.44));
              if (Array.isArray(matSpec.light) && matSpec.light.length >= 2) matLightPt = matSpec.light.map(Number);
              else matLightDir = dirOf(matSpec.light ?? -55, [-0.5, -0.85]);
              const qRaw = Array.isArray(matSpec.perspective) && matSpec.perspective.length === 4
                ? matSpec.perspective
                : (region.length === 4 ? region : null);
              if (qRaw) {
                let quad = qRaw.map((pt) => [Number(pt[0]), Number(pt[1])]);
                // Auto-orient quad so edge (p0->p1) is the upper edge (`v=0`) and (p3->p2) is the lower edge (`v=1`)
                if ((quad[0][1] + quad[1][1]) * 0.5 > (quad[2][1] + quad[3][1]) * 0.5) {
                  quad = [quad[3], quad[2], quad[1], quad[0]];
                }
                if (quad[0][0] > quad[1][0] && quad[3][0] > quad[2][0]) {
                  quad = [quad[1], quad[0], quad[3], quad[2]];
                }
                const [p0, p1, p2, p3] = quad;
                const topW = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
                const botW = Math.hypot(p2[0] - p3[0], p2[1] - p3[1]);
                const leftH = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
                const rightH = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
                const avgW = (topW + botW) * 0.5;
                const avgH = (leftH + rightH) * 0.5;
                // Exact 3x3 projective homography from unit square [0..1]^2 -> quad, then adjugate inverse (true 3D foreshortening!)
                const dx1 = p1[0] - p2[0], dx2 = p3[0] - p2[0], sx = p0[0] - p1[0] + p2[0] - p3[0];
                const dy1 = p1[1] - p2[1], dy2 = p3[1] - p2[1], sy = p0[1] - p1[1] + p2[1] - p3[1];
                const det = dx1 * dy2 - dx2 * dy1;
                if (avgW > 12 && avgH > 12 && Math.abs(det) > 1e-4) {
                  const g = (sx * dy2 - dx2 * sy) / det;
                  const h = (dx1 * sy - sx * dy1) / det;
                  const a = p1[0] - p0[0] + g * p1[0], b = p3[0] - p0[0] + h * p3[0], c = p0[0];
                  const dH = p1[1] - p0[1] + g * p1[1], e = p3[1] - p0[1] + h * p3[1], f = p0[1];
                  invH = {
                    A: e - f * h, B: c * h - b, C: b * f - c * e,
                    D: f * g - dH, E: a - c * g, F: c * dH - a * f,
                    G: dH * h - e * g, H: b * g - a * h, I: a * e - b * dH,
                  };
                  matCols = Math.max(2, Number(matSpec.cols ?? (avgW / matScale)));
                  matRows = Math.max(2, Number(matSpec.rows ?? (avgH / (matKind === 'brick' ? matScale * 0.52 : matKind === 'cobble' ? matScale * 0.58 : matScale * 0.72))));
                }
              }
            }
            const projectUV = (wx, wy) => {
              const m = invH;
              const den = m.G * wx + m.H * wy + m.I;
              if (Math.abs(den) < 1e-6) return [0.5, 0.5];
              return [(m.A * wx + m.B * wy + m.C) / den, (m.D * wx + m.E * wy + m.F) / den];
            };
            const hash2 = (ix, iy) => {
              const h = Math.sin(ix * 127.1 + iy * 311.7 + (Number(item.seed ?? seed) * 19.3)) * 43758.5453;
              return h - Math.floor(h);
            };

            for (let py = 0; py < box.h; py++) {
              const wy = box.y + py;
              for (let px = 0; px < box.w; px++) {
                const idx = py * box.w + px;
                let a = aOrig[idx];
                if (aBlurSoft) {
                  if (softDir) {
                    const axL = aOrig[py * box.w + Math.max(0, px - 2)], axR = aOrig[py * box.w + Math.min(box.w - 1, px + 2)];
                    const ayU = aOrig[Math.max(0, py - 2) * box.w + px], ayD = aOrig[Math.min(box.h - 1, py + 2) * box.w + px];
                    const gx = axL - axR, gy = ayU - ayD;
                    const gl = Math.hypot(gx, gy);
                    const sideW = gl > 0.02 ? smooth(-0.1, 0.55, (gx * softDir[0] + gy * softDir[1]) / gl) : 0;
                    const bDx = (px - box.w * 0.5) / Math.max(1, box.w * 0.5), bDy = (py - box.h * 0.5) / Math.max(1, box.h * 0.5);
                    const regionSide = smooth(-0.15, 0.45, bDx * softDir[0] + bDy * softDir[1]);
                    const w = Math.max(sideW, regionSide * (a < 0.98 ? 1 : 0));
                    a = a + (aBlurSoft[idx] - a) * w;
                  } else {
                    a = aBlurSoft[idx];
                  }
                }
                if (a <= 0.004) { d[idx * 4 + 3] = 0; continue; }
                const wx = box.x + px;
                const o = idx * 4;
                let r = d[o] || baseRgb[0], g = d[o + 1] || baseRgb[1], b = d[o + 2] || baseRgb[2];

                // Perspective-aware hand-painted gouache surface material (`画三省七`: irregular block sizes, worn joints, perspective distance fade)
                if (matKind) {
                  let mu, mv, uNorm, vNorm, perspFade = 1;
                  if (invH) {
                    [uNorm, vNorm] = projectUV(wx, wy);
                    mu = uNorm * matCols;
                    mv = vNorm * matRows;
                    // Compute local screen-pixel size of one material unit via UV Jacobian so distant masonry fades cleanly (`越远越淡`)!
                    const [uDx, vDx] = projectUV(wx + 1, wy);
                    const [uDy, vDy] = projectUV(wx, wy + 1);
                    const duPx = Math.hypot((uDx - uNorm) * matCols, (uDy - uNorm) * matCols);
                    const dvPx = Math.hypot((vDx - vNorm) * matRows, (vDy - vNorm) * matRows);
                    const cellPx = 1 / Math.max(1e-4, Math.max(duPx, dvPx));
                    perspFade = smooth(3.6, 15.5, cellPx);
                  } else {
                    uNorm = (wx - x0) / Math.max(1, x1 - x0);
                    vNorm = (wy - y0) / Math.max(1, y1 - y0);
                    mu = (wx - x0) / matScale;
                    mv = (wy - y0) / (matKind === 'brick' ? matScale * 0.52 : matKind === 'cobble' ? matScale * 0.58 : matScale * 0.72);
                    perspFade = smooth(3.6, 12.0, matScale);
                  }
                  const wobU = (fbm(nMura, wx / 18, wy / 18, 1, 2) - 0.5) * 0.15;
                  const wobV = (fbm(nMura, wx / 18 + 13.7, wy / 18 - 5.1, 1, 2) - 0.5) * 0.15;
                  // Suggest detail selectively (`画三省七`): crisp near light or variation clusters, softer in deep shadows & far distance
                  let lightProx = 0.75;
                  if (matLightPt) {
                    const dist = Math.hypot(wx - matLightPt[0], wy - matLightPt[1]);
                    lightProx = 0.50 + 0.70 * smooth(Math.max(W, H) * 0.55, 40, dist);
                  }
                  const clusterFbm = fbm(nMura, wx / 62 + 7.1, wy / 62 - 3.3, 1, 2);
                  const detailGate = clamp((0.28 + 0.82 * smooth(0.28, 0.72, clusterFbm) * lightProx) * perspFade, 0, 1.15);

                  if (matKind === 'stone' || matKind === 'brick' || matKind === 'cobble') {
                    // Distinct bond geometry per material:
                    // - `stone`: irregular ashlar course heights (`0.65x..1.45x`) & varied stone lengths (`0.6x..1.6x`)
                    // - `brick`: slender clay courses with Flemish stretcher/header variation & worn lime mortar
                    // - `cobble`: pillow-rounded river/street cobbles with wide triangular corner pockets & wet crowns
                    const mvWarp = matKind === 'stone'
                      ? mv + 0.27 * Math.sin(mv * 1.42 + 0.6) + 0.15 * Math.cos(mv * 0.67 - 1.3) + wobV * 0.85
                      : matKind === 'cobble'
                        ? mv + 0.16 * Math.sin(mv * 1.9 + mu * 0.35) + wobV * 1.25
                        : mv + 0.08 * Math.sin(mv * 1.6) + wobV * 0.55;
                    const row = Math.floor(mvWarp);
                    const fv = mvWarp - row;
                    const rowRand = hash2(row, 17);
                    const stagger = matKind === 'stone'
                      ? rowRand * 0.92
                      : (row & 1) * 0.49 + (rowRand - 0.5) * (matKind === 'cobble' ? 0.34 : 0.12);
                    const muRaw = mu + stagger + wobU * (matKind === 'cobble' ? 1.3 : 0.85);
                    const muWarp = matKind === 'stone'
                      ? muRaw + 0.31 * Math.sin(muRaw * 1.18 + row * 2.37) + 0.17 * Math.cos(muRaw * 2.15 - row * 1.41)
                      : matKind === 'brick'
                        ? muRaw + 0.18 * Math.sin(muRaw * 1.57 + (row & 1) * 1.57)
                        : muRaw + 0.24 * Math.sin(muRaw * 1.65 + row * 3.1);
                    const col = Math.floor(muWarp);
                    const fu = muWarp - col;
                    const jitter = hash2(col, row);
                    const warmJ = (hash2(col + 31, row + 7) - 0.5) * 26 * matStr * (0.35 + 0.65 * perspFade);
                    const valJ = (jitter - 0.48) * (matKind === 'stone' ? 36 : 30) * matStr * (0.30 + 0.70 * perspFade);
                    const mortarW = (matKind === 'cobble' ? 0.135 : matKind === 'brick' ? 0.092 : 0.072) * (0.72 + 0.58 * hash2(col + 11, row + 23));
                    const edgeX = Math.min(fu, 1 - fu);
                    const edgeY = Math.min(fv, 1 - fv);
                    // Chipped corners & pillow rounding (strongest on `cobble`, weathered corner chips on `stone`)
                    const cornerDist = Math.hypot(edgeX, edgeY);
                    const chipWear = fbm(nMura, wx / 8.5 + 5.1, wy / 8.5 - 2.9, 1, 2) * matWeather;
                    let cellEdge = Math.min(edgeX, edgeY);
                    if (matKind === 'cobble') {
                      const roundR = 0.28 + 0.10 * jitter;
                      if (edgeX < roundR && edgeY < roundR) {
                        cellEdge = Math.max(0, roundR - Math.hypot(roundR - edgeX, roundR - edgeY));
                      }
                    } else if (cornerDist < 0.22) {
                      cellEdge = Math.max(0, cellEdge - (0.22 - cornerDist) * chipWear * 0.55);
                    }
                    // Broken hand-painted joints: omit chunks of mortar across plastered/weathered stone spans
                    const seamNoise = fbm(nMura, wx / 12 + 2.3, wy / 12 - 4.7, 1, 2);
                    const seamBroken = matKind === 'stone'
                      ? smooth(0.30, 0.72, seamNoise)
                      : smooth(0.20, 0.64, seamNoise);
                    const mortar = (1 - smooth(mortarW * 0.48, mortarW * 1.55, cellEdge)) * seamBroken * detailGate * matStr;
                    // Sunlit/top chipped bevel on upper edge + shadow bevel on bottom edge (fades cleanly in distance)
                    const topLip = (1 - smooth(mortarW, mortarW + 0.22, fv)) * smooth(mortarW, mortarW + 0.16, edgeX) * 0.38 * lightProx * perspFade * matStr;
                    const botShade = (1 - smooth(mortarW, mortarW + 0.20, 1 - fv)) * 0.26 * perspFade * matStr;
                    r += valJ + warmJ * 0.55 + topLip * 36 - botShade * 28;
                    g += valJ * 0.96 + warmJ * 0.2 + topLip * 32 - botShade * 28;
                    b += valJ * 0.92 - warmJ * 0.45 + topLip * 26 - botShade * 24;
                    if (matKind === 'cobble') {
                      // Wet rain-slicked specular sheen across rounded cobblestone crowns catching sky & window light
                      const crown = smooth(0.14, 0.48, cellEdge * 1.9) * (0.50 + 0.50 * jitter);
                      const wetGlint = crown * smooth(0.42, 0.84, fbm(nMura, wx / 24, wy / 12, 1, 2)) * lightProx * perspFade * matStr * 0.52;
                      r += wetGlint * 46; g += wetGlint * 42; b += wetGlint * 36;
                    }
                    if (mortar > 0.01) {
                      const mk = clamp(mortar * 0.78);
                      r += (matGrout[0] - r) * mk;
                      g += (matGrout[1] - g) * mk;
                      b += (matGrout[2] - b) * mk;
                    }
                  } else if (matKind === 'tile' || matKind === 'slate') {
                    const row = Math.floor(mv + wobV * 0.7);
                    const stagger = (row & 1) * 0.5;
                    const col = Math.floor(mu + stagger + wobU * 0.5);
                    const fu = (mu + stagger + wobU * 0.5) - col;
                    const fv = (mv + wobV * 0.7) - row;
                    const hT = hash2(col, row);
                    const scallop = matKind === 'tile' ? Math.sin(clamp(fu) * Math.PI) * 0.16 : 0;
                    const overlap = smooth(0.76 + scallop, 0.96 + scallop, fv);
                    const sideSeam = (1 - smooth(0.03, 0.11, Math.min(fu, 1 - fu))) * 0.55;
                    const crestLip = (1 - smooth(0.04, 0.24, fv)) * (0.45 + 0.55 * hT) * lightProx;
                    const tileVar = (hT - 0.48) * 32 * matStr;
                    const tileWarm = (hash2(col + 19, row + 41) - 0.5) * 18 * matStr;
                    const crease = clamp((overlap * 0.88 + sideSeam * 0.45) * detailGate * matStr);
                    r += tileVar + tileWarm * 0.5 + crestLip * 28 * matStr;
                    g += tileVar * 0.96 + tileWarm * 0.15 + crestLip * 28 * matStr;
                    b += tileVar * 0.94 - tileWarm * 0.4 + crestLip * 32 * matStr;
                    if (crease > 0.01) {
                      r += (matGrout[0] - r) * crease * 0.74;
                      g += (matGrout[1] - g) * crease * 0.74;
                      b += (matGrout[2] - b) * crease * 0.74;
                    }
                  } else if (matKind === 'wood') {
                    const plank = Math.floor(mv + wobV * 0.35);
                    const fv = (mv + wobV * 0.35) - plank;
                    const pVar = (hash2(plank, 9) - 0.5) * 24 * matStr;
                    const grain = (fbm(nMura, mu * 0.35 + plank * 3.7, mv * 4.8 + Math.sin(mu * 0.8 + plank) * 0.45, 1, 3) - 0.5) * 32 * matStr;
                    const seam = (1 - smooth(0.02, 0.09, Math.min(fv, 1 - fv))) * 0.72 * matStr;
                    r += pVar + grain * 1.05; g += pVar * 0.94 + grain * 0.92; b += pVar * 0.85 + grain * 0.75;
                    if (seam > 0.01) {
                      r += (matGrout[0] - r) * seam * 0.75;
                      g += (matGrout[1] - g) * seam * 0.75;
                      b += (matGrout[2] - b) * seam * 0.75;
                    }
                  } else if (matKind === 'plaster' || matKind === 'stucco') {
                    const pat = (fbm(nMura, wx / 26, wy / 26, 1, 3) - 0.5) * 34 * matStr;
                    const fineT = (fbm(nMura, wx / 6.5 + 11, wy / 6.5 - 8, 1, 2) - 0.5) * 14 * matStr;
                    const damp = smooth(0.58, 1.0, clamp(vNorm)) * matWeather * 0.38;
                    const streak = smooth(0.62, 0.88, fbm(nMura, wx / 9, wy / 65, 1, 2)) * matWeather * 0.24;
                    r += pat + fineT; g += pat * 0.96 + fineT; b += pat * 0.90 + fineT;
                    const dk = clamp(damp + streak);
                    r += (matGrout[0] - r) * dk;
                    g += (matGrout[1] - g) * dk;
                    b += (matGrout[2] - b) * dk;
                  } else if (matKind === 'fabric' || matKind === 'weave') {
                    const diag = Math.sin((wx + wy) * 1.15) * 0.5 + Math.sin((wx - wy) * 1.15) * 0.5;
                    const weave = diag * 7 * matStr + (fbm(nMura, wx / 20, wy / 20, 1, 2) - 0.5) * 16 * matStr;
                    r += weave; g += weave; b += weave;
                  }

                  // Shared organic weathering stains (rain drips + base capillary dampness)
                  if (matWeather > 0.02 && matKind !== 'plaster' && matKind !== 'stucco' && matKind !== 'fabric') {
                    const streak = smooth(0.66, 0.90, fbm(nMura, wx / 12 + 4.2, wy / 72, 1, 2)) * matWeather * 0.26;
                    const baseDamp = smooth(0.72, 1.0, clamp(vNorm)) * matWeather * 0.22;
                    const wk = clamp(streak + baseDamp);
                    if (wk > 0.005) {
                      r += (matGrout[0] - r) * wk;
                      g += (matGrout[1] - g) * wk;
                      b += (matGrout[2] - b) * wk;
                    }
                  }
                }

                if (mura > 0.005) {
                  const u = wx * bux + wy * buy;
                  const v = -wx * buy + wy * bux;
                  const lum01 = clamp((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255);
                  const midGate = 0.42 + 0.58 * (4 * lum01 * (1 - lum01));
                  const mv = (fbm(nMura, u / mScale, v / (mScale * 0.72), 1, 3) - 0.48) * mura * midGate;
                  const gran = (fbm(nMura, wx / 9.5 + 31.7, wy / 9.5 - 14.3, 1, 2) - 0.5) * mura * 13 * midGate;
                  const warmShift = (fbm(nMura, wx / (mScale * 1.15) + 19.3, wy / (mScale * 1.15) - 7.7, 1, 2) - 0.49) * (6 + mura * 22) * midGate;
                  r += mv * 44 + gran + warmShift * 0.92;
                  g += mv * 39 + gran * 0.94 + warmShift * 0.22;
                  b += mv * 34 + gran * 0.88 - warmShift * 0.92;
                }
                if (bristles > 0.005) {
                  const u = wx * bux + wy * buy;
                  const v = -wx * buy + wy * bux;
                  const streak = (fbm(nMura, u / 46 + 5.1, v / 3.8 - 2.3, 1, 2) - 0.5) * bristles * 34;
                  r += streak; g += streak * 0.96; b += streak * 0.92;
                }
                if (aBlurPool && a > 0.12) {
                  // Watercolor pigment edge pooling (`水彩境界`): collects slightly darker saturated pigment just inside the rim
                  const rim = clamp((a - aBlurPool[idx]) * 3.2, 0, 1) * edgePool * 0.68;
                  if (rim > 0.01) {
                    r += (poolRgb[0] - r) * rim;
                    g += (poolRgb[1] - g) * rim;
                    b += (poolRgb[2] - b) * rim;
                  }
                }
                if (aBlurRim && a > 0.22) {
                  // Directional light-facing bevel highlight along polygon edge
                  const axL = aOrig[py * box.w + Math.max(0, px - 2)], axR = aOrig[py * box.w + Math.min(box.w - 1, px + 2)];
                  const ayU = aOrig[Math.max(0, py - 2) * box.w + px], ayD = aOrig[Math.min(box.h - 1, py + 2) * box.w + px];
                  const nx = axL - axR, ny = ayU - ayD;
                  const nl = Math.hypot(nx, ny);
                  if (nl > 0.02) {
                    let lx2, ly2;
                    if (rimPt) {
                      const dx = rimPt[0] - wx, dy = rimPt[1] - wy, dl = Math.hypot(dx, dy) || 1;
                      lx2 = dx / dl; ly2 = dy / dl;
                    } else {
                      lx2 = rimDir[0]; ly2 = rimDir[1];
                    }
                    const facing = smooth(0.05, 0.72, (nx * lx2 + ny * ly2) / nl);
                    const band = clamp((a - aBlurRim[idx]) * 3.4, 0, 1) * facing * rimStr;
                    if (band > 0.01) {
                      r += (rimRgb[0] - r) * band;
                      g += (rimRgb[1] - g) * band;
                      b += (rimRgb[2] - b) * band;
                    }
                  }
                }
                d[o] = clamp(Math.round(r), 0, 255);
                d[o + 1] = clamp(Math.round(g), 0, 255);
                d[o + 2] = clamp(Math.round(b), 0, 255);
                d[o + 3] = clamp(Math.round(a * 255), 0, 255);
              }
            }
            bx.putImageData(img, box.x, box.y);
          }
          if (innerSpec) {
            // Clipped overhang / interior occlusion shadow (`source-atop`) inside the polygon
            const iStr = clamp(Number(innerSpec.strength ?? innerSpec.opacity ?? 0.45), 0, 1);
            const iBlur = Math.max(1, Number(innerSpec.blur ?? 10));
            const idx = Number(innerSpec.dx ?? 0);
            const idy = Number(innerSpec.dy ?? 8);
            const iCol = parseColor(innerSpec.color ?? '#0f1628');
            const shMask = canvas(W, H);
            const smx = shMask.getContext('2d');
            smx.fillStyle = rgbCss(iCol, 1);
            smx.fillRect(box.x, box.y, box.w, box.h);
            smx.globalCompositeOperation = 'destination-out';
            smx.save();
            smx.translate(idx, idy);
            smx.fill(path, rule);
            smx.restore();
            const blurredSh = blurClamped(shMask, iBlur);
            bx.save();
            bx.globalCompositeOperation = 'source-atop';
            bx.globalAlpha = iStr;
            bx.drawImage(blurredSh, 0, 0);
            bx.restore();
          }
          grainPass(buf, item.grain ?? 0.2, box);
          lx.save();
          lx.globalAlpha = clamp(item.opacity ?? 1);
          lx.globalCompositeOperation = item.blend ?? 'source-over';
          lx.drawImage(buf, 0, 0);
          lx.restore();
          return;
        }
        case 'wash': {
          // One wet area, in one colour, `color` -> `to` along `direction`, or multi-stop `stops` along `from` -> `to` / `direction`.
          const hasPointEndpoints = Array.isArray(item.from) && item.from.length === 2 && Number.isFinite(Number(item.from[0])) && Array.isArray(item.to) && item.to.length === 2 && Number.isFinite(Number(item.to[0]));
          const hasMultiStops = Array.isArray(item.stops) && item.stops.length >= 2;
          const normStop = (s, i, n) => {
            if (Array.isArray(s) && s.length === 2 && typeof s[0] === 'number' && (typeof s[1] === 'string' || Array.isArray(s[1]))) return [clamp(s[0]), parseColor(s[1])];
            if (s && typeof s === 'object' && !Array.isArray(s)) return [clamp(Number(s.at ?? s.offset ?? i / Math.max(1, n - 1))), parseColor(s.color ?? '#7a9fb8')];
            return [i / Math.max(1, n - 1), parseColor(s)];
          };
          const parsedStops = hasMultiStops ? item.stops.map((s, i) => normStop(s, i, item.stops.length)) : null;
          const from = parsedStops ? parsedStops[0][1] : parseColor(item.color ?? '#7a9fb8');
          const to = parsedStops ? parsedStops[parsedStops.length - 1][1] : (item.to && !hasPointEndpoints ? parseColor(item.to) : from);
          const [dx, dy] = dirOf(item.direction, [0, 1]);
          const colours = canvas(W, H);
          const kx = colours.getContext('2d');
          const hw = Math.max(1, Math.abs(dx) * (x1 - x0) / 2 + Math.abs(dy) * (y1 - y0) / 2);
          const grad = hasPointEndpoints
            ? kx.createLinearGradient(Number(item.from[0]), Number(item.from[1]), Number(item.to[0]), Number(item.to[1]))
            : kx.createLinearGradient(cx0 - dx * hw, cy0 - dy * hw, cx0 + dx * hw, cy0 + dy * hw);
          if (parsedStops) {
            for (const [at, rgb] of parsedStops) grad.addColorStop(at, rgbCss(rgb));
          } else {
            grad.addColorStop(0, rgbCss(from));
            grad.addColorStop(1, rgbCss(to));
          }
          kx.fillStyle = grad;
          kx.fillRect(0, 0, W, H);
          const buf = canvas(W, H);
          const bx = buf.getContext('2d');
          bx.fillStyle = '#000';
          bx.globalAlpha = clamp(item.strength ?? (hasMultiStops ? 0.94 : 0.55));
          bx.beginPath();
          region.forEach((p, i) => (i ? bx.lineTo(p[0], p[1]) : bx.moveTo(p[0], p[1])));
          bx.closePath();
          bx.fill();
          const fullBleed = (hasMultiStops || item.seamless === true) && (x1 - x0) >= W * 0.94 && (y1 - y0) >= H * 0.28;
          if (fullBleed) {
            const nWash = noise2(seed * 37 + 13);
            const out = bx.getImageData(0, 0, W, H);
            const col = kx.getImageData(0, 0, W, H).data;
            const gran = Number(item.granulation ?? 0.55) * 9;
            for (let y = 0; y < H; y++) {
              for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4;
                if (!out.data[i + 3]) continue;
                const mura = (fbm(nWash, x / 95, y / 68, 1, 3) - 0.5) * gran;
                out.data[i] = clamp(col[i] + mura, 0, 255);
                out.data[i + 1] = clamp(col[i + 1] + mura * 0.92, 0, 255);
                out.data[i + 2] = clamp(col[i + 2] + mura * 0.85, 0, 255);
              }
            }
            bx.putImageData(out, 0, 0);
          } else {
            const span = Math.min(x1 - x0, y1 - y0);
            wetPass(buf, from, { size: clamp(span * 0.3, 40, 400), spread: item.spread ?? 6, edges: item.edges ?? 0.8, granulation: item.granulation ?? 0.7, bloom: item.bloom ?? 0.5 }, boxOf(region, (item.spread ?? 6) * 4 + 12));
            const out = bx.getImageData(0, 0, W, H);
            const col = kx.getImageData(0, 0, W, H).data;
            for (let i = 0; i < W * H * 4; i += 4) {
              if (!out.data[i + 3]) continue;
              out.data[i] = col[i];
              out.data[i + 1] = col[i + 1];
              out.data[i + 2] = col[i + 2];
            }
            bx.putImageData(out, 0, 0);
          }
          const lx = layer.getContext('2d');
          lx.save();
          lx.globalAlpha = clamp(item.opacity ?? 1);
          lx.globalCompositeOperation = item.blend ?? (hasMultiStops ? 'source-over' : 'multiply');
          lx.drawImage(buf, 0, 0);
          lx.restore();
          return;
        }
        default:
          notes.push(`No fill "${kind}"; known: hatch, crosshatch, scribble, stipple, splatter, wash, flat.`);
          return;
      }
      for (const pts of lines) stroke(layer, { ...base, points: pts });
    }


    /**
     * Many strokes of one medium laid into one buffer and treated once (the paper's tooth, a marker's pooling),
     * then put on the layer: thousands of hairs or blades cost one pass, not one canvas each. Wet media go one by one.
     */
    function batch(layer, items, opts = {}) {
      if (!items.length) return;
      const name = items[0].stroke ?? 'pencil';
      const m = MEDIA[name];
      if (!m) return notes.push(`No brush "${name}"; known: ${Object.keys(MEDIA).join(', ')}.`);
      if (m.wet) return items.forEach((it) => stroke(layer, it));
      const buf = canvas(W, H);
      const bx = buf.getContext('2d');
      const all = [];
      let big = 1;
      for (const it of items) {
        const size = Math.max(0.5, it.size ?? (m.tip === 'grain' ? 3 : 6));
        big = Math.max(big, size);
        marks(bx, it, m, parseColor(it.color ?? '#222'), size, it.points);
        for (const q of it.points) all.push(q);
      }
      const box = boxOf(all, big * 1.5 + 6);
      if (m.dry) grainPass(buf, m.dry * (opts.grain ?? 1), box);
      if (m.pool) poolPass(buf, m.pool, box);
      const lx = layer.getContext('2d');
      lx.save();
      lx.globalAlpha = clamp((opts.opacity ?? 1) * (m.flat ? m.flow / (1 - (m.pool ?? 0) * 0.6) : 1));
      lx.globalCompositeOperation = opts.blend ?? m.blend;
      if (opts.clip) clipTo(lx, opts.clip);
      lx.drawImage(buf, 0, 0);
      lx.restore();
    }

    const range = (v, d) => (Array.isArray(v) ? [Number(v[0]), Number(v[1] ?? v[0])] : v !== undefined ? [Number(v), Number(v)] : d);
    const pick = (list) => list[Math.floor(random() * list.length)];
    const colorsOf = (item, d) => (Array.isArray(item.colors) && item.colors.length ? item.colors : [item.color ?? d]);
    /** A point inside a region, by trying; null when the region is too thin to hit. */
    function somewhere(region) {
      const [x0, y0, x1, y1] = bounds(region);
      for (let k = 0; k < 60; k++) {
        const x = x0 + random() * (x1 - x0);
        const y = y0 + random() * (y1 - y0);
        if (inside(region, x, y)) return [x, y];
      }
      return null;
    }

    /**
     * Strands: hair, fur, grass, feathers' barbs, fine lines of any kind, grown in numbers. Along a guide curve
     * (`along`) they follow its direction (hair) or grow out from it (fur, grass: `side`); over a region they rise
     * from roots scattered in it, in a direction that a gentle flow bends. Each is a tapered stroke whose pressure
     * swells and fades, with its own length, width and colour from the lists given.
     */
    function strands(layer, item) {
      const kind = item.strands;
      const count = Math.max(1, Math.min(6000, Math.round(item.count ?? 150)));
      const [l0, l1] = range(item.length, kind === 'grass' ? [30, 70] : kind === 'fur' ? [8, 18] : [60, 140]);
      // Fine lines stay whole in ink; pencil on rough paper breaks them into dashes.
      const medium = item.brush ?? (kind === 'fur' ? 'pencil' : 'ink');
      const colors = colorsOf(item, '#3b2a1e');
      const [w0, w1] = range(item.size, kind === 'grass' ? [1.5, 3] : [0.8, 1.8]);
      const curl = item.curl ?? (kind === 'hair' ? 0.25 : 0.4);
      const jitter = ((item.jitter ?? (kind === 'hair' ? 6 : 14)) * Math.PI) / 180;
      const flow = noise2(Math.floor(random() * 1e6));
      const guide = Array.isArray(item.along) && item.along.length > 1 ? resample(item.along, 2, false, true) : null;
      const region = item.region ?? (guide ? null : full);
      const out = [];
      const nearest = (x, y) => {
        let best = guide[0];
        let bd = Infinity;
        for (let g = 0; g < guide.length; g += 2) {
          const d = (guide[g].x - x) ** 2 + (guide[g].y - y) ** 2;
          if (d < bd) {
            bd = d;
            best = guide[g];
          }
        }
        return best;
      };
      const side = item.side === 'right' ? 1 : -1;
      const [dx0, dy0] = dirOf(item.direction, [0, -1]);
      for (let k = 0; k < count; k++) {
        let x;
        let y;
        let a;
        if (guide) {
          const g = guide[Math.floor(random() * guide.length)];
          const across = (random() - 0.5) * (item.spread ?? (kind === 'hair' ? 14 : 4));
          x = g.x - Math.sin(g.angle) * across;
          y = g.y + Math.cos(g.angle) * across;
          a = kind === 'hair' || item.follow ? g.angle : g.angle + (side * Math.PI) / 2;
        } else {
          const at = somewhere(region);
          if (!at) break;
          [x, y] = at;
          a = Math.atan2(dy0, dx0);
        }
        a += (random() - 0.5) * 2 * jitter;
        const L = l0 + random() * (l1 - l0);
        const segs = Math.max(3, Math.min(40, Math.round(L / 5)));
        const pts = [];
        const base = item.pressure ?? 0.85;
        for (let sI = 0; sI <= segs; sI++) {
          const t = sI / segs;
          // Pressure swells from the root and fades to the tip, as a flicked stroke does.
          pts.push([x, y, base * (0.35 + 0.65 * Math.sin(Math.PI * Math.min(1, 0.2 + t * 0.8)))]);
          if (guide && (kind === 'hair' || item.follow)) {
            const g = nearest(x, y);
            let want = g.angle;
            const diff = Math.atan2(Math.sin(want - a), Math.cos(want - a));
            a += diff * 0.35;
          }
          a += (flow(x / 70, y / 70) - 0.5) * curl * 0.9 + (item.bend ?? 0) * (Math.PI / 180) / segs;
          x += (Math.cos(a) * L) / segs;
          y += (Math.sin(a) * L) / segs;
        }
        out.push({ stroke: medium, color: pick(colors), size: w0 + random() * (w1 - w0), points: pts, taper: item.taper ?? 0.45, tremor: item.tremor ?? 0.2, generated: true });
      }
      batch(layer, out, { opacity: item.opacity, blend: item.blend ? BLENDS_IN[item.blend] ?? item.blend : undefined, clip: item.clip });
    }

    /** Unit outlines (about 1 across, centred) of the things scatter lays down. */
    const SHAPES = {
      leaf: (k) => {
        const out = [];
        for (let i = 0; i <= 16; i++) {
          const t = i / 16;
          out.push([t - 0.5, -0.24 * Math.pow(Math.sin(Math.PI * t), 0.75) * (1 - 0.25 * t)]);
        }
        for (let i = 15; i > 0; i--) {
          const t = i / 16;
          out.push([t - 0.5, 0.24 * Math.pow(Math.sin(Math.PI * t), 0.75) * (1 - 0.25 * t)]);
        }
        return out;
      },
      petal: () => {
        const out = [];
        for (let i = 0; i < 24; i++) {
          const t = (i / 24) * Math.PI * 2;
          const r = 0.5 * (0.55 + 0.45 * Math.cos(t));
          out.push([Math.cos(t) * r * 1.1 - 0.05, Math.sin(t) * r * 0.75]);
        }
        return out;
      },
      stone: (k) => {
        const out = [];
        const n = noise2(k * 977 + 13);
        for (let i = 0; i < 20; i++) {
          const t = (i / 20) * Math.PI * 2;
          const r = 0.5 * (0.75 + 0.35 * n(Math.cos(t) + 2, Math.sin(t) + 2));
          out.push([Math.cos(t) * r, Math.sin(t) * r * 0.72]);
        }
        return out;
      },
      dot: () => Array.from({ length: 16 }, (_, i) => [Math.cos((i / 16) * Math.PI * 2) * 0.5, Math.sin((i / 16) * Math.PI * 2) * 0.5]),
      star: () => Array.from({ length: 10 }, (_, i) => {
        const r = i % 2 ? 0.2 : 0.5;
        const t = (i / 10) * Math.PI * 2 - Math.PI / 2;
        return [Math.cos(t) * r, Math.sin(t) * r];
      }),
      dash: () => [[-0.5, -0.06], [0.5, -0.06], [0.5, 0.06], [-0.5, 0.06]],
      blade: () => {
        const out = [];
        for (let i = 0; i <= 10; i++) {
          const t = i / 10;
          out.push([t - 0.5, -0.07 * (1 - t) + 0.12 * t * t]);
        }
        for (let i = 10; i >= 0; i--) {
          const t = i / 10;
          out.push([t - 0.5, 0.07 * (1 - t) + 0.12 * t * t]);
        }
        return out;
      },
      drop: () => Array.from({ length: 24 }, (_, i) => {
        const t = (i / 24) * Math.PI * 2;
        const r = 0.5 * (1 - 0.45 * Math.max(0, Math.cos(t)) ** 3);
        return [Math.cos(t) * r, Math.sin(t) * r * 0.8];
      }),
    };

    const mix = (a, b, t) => a.map((v, i) => (i < 3 ? v + (b[i] - v) * t : v));
    const lighten = (rgb, t) => mix(rgb, t > 0 ? [255, 255, 255, rgb[3]] : [0, 0, 0, rgb[3]], Math.abs(t));

    /**
     * Scatter: leaves, petals, stones, dots, stars, dashes, blades or drops laid down in a region or along a path,
     * each with its own size, turn and colour from the lists given; on the side the light comes from they come out
     * lighter (`light`), with an outline and a leaf's midrib when asked. Edges are a little uneven, as cut or painted.
     */
    function scatter(layer, item) {
      const kind = item.scatter;
      const make = SHAPES[kind];
      if (!make) return notes.push(`No scatter shape "${kind}"; known: ${Object.keys(SHAPES).join(', ')} (or place a symbol with use).`);
      const guide = Array.isArray(item.along) && item.along.length > 1 ? resample(item.along, 2, false, true) : null;
      const region = item.region ?? full;
      const [x0, y0, x1, y1] = bounds(region);
      const area = Math.max(1, (x1 - x0) * (y1 - y0));
      const count = Math.max(1, Math.min(4000, Math.round(item.count ?? (area / 10000) * (item.density ?? 3))));
      const [s0, s1] = range(item.size, [10, 22]);
      const colors = colorsOf(item, '#7a8a3a').map((c) => parseColor(c));
      const light = item.light !== undefined ? dirOf(item.light, [-0.707, -0.707]) : null;
      const cxr = (x0 + x1) / 2;
      const cyr = (y0 + y1) / 2;
      const half = Math.max(1, Math.hypot(x1 - x0, y1 - y0) / 2);
      const flow = noise2(Math.floor(random() * 1e6));
      const buf = canvas(W, H);
      const bx = buf.getContext('2d');
      const rough = item.rough ?? 0.06;
      const placedAt = [];
      for (let k = 0; k < count; k++) {
        let x;
        let y;
        let along = 0;
        if (guide) {
          const g = guide[Math.floor(random() * guide.length)];
          const off = (random() - 0.5) * (item.spread ?? 10);
          x = g.x - Math.sin(g.angle) * off;
          y = g.y + Math.cos(g.angle) * off;
          along = g.angle;
        } else {
          const at = somewhere(region);
          if (!at) break;
          [x, y] = at;
        }
        const size = s0 + random() * (s1 - s0);
        const rot = item.rotate === 'flow' ? (flow(x / 120, y / 120) - 0.5) * Math.PI * 2 : item.rotate === 'along' ? along : Array.isArray(item.rotate) ? ((Number(item.rotate[0]) + random() * (Number(item.rotate[1]) - Number(item.rotate[0]))) * Math.PI) / 180 : typeof item.rotate === 'number' ? (item.rotate * Math.PI) / 180 : random() * Math.PI * 2;
        let rgb = pick(colors);
        if (item.vary !== 0) rgb = lighten(rgb, (random() - 0.5) * (item.vary ?? 0.16));
        if (light) {
          // Lit from one side: lighter towards the light, darker away from it.
          const t = ((x - cxr) * light[0] + (y - cyr) * light[1]) / half;
          rgb = lighten(rgb, clamp(t, -1, 1) * (item.shade ?? 0.28));
        }
        const poly = make(k).map(([px, py]) => {
          const j = 1 + (random() - 0.5) * rough * 2;
          return [(px * Math.cos(rot) - py * Math.sin(rot)) * size * j, (px * Math.sin(rot) + py * Math.cos(rot)) * size * j];
        });
        const drawShape = (cxAt, cyAt) => {
          bx.beginPath();
          poly.forEach((q, i) => (i ? bx.lineTo(cxAt + q[0], cyAt + q[1]) : bx.moveTo(cxAt + q[0], cyAt + q[1])));
          bx.closePath();
          bx.fillStyle = rgbCss(rgb);
          bx.globalAlpha = clamp(item.opacity ?? 1);
          bx.fill();
          if (item.outline) {
            bx.lineWidth = Math.max(0.5, item.outline.size ?? 1);
            bx.strokeStyle = rgbCss(parseColor(item.outline.color ?? '#2b241d'));
            bx.stroke();
          }
          if (kind === 'leaf' && item.vein !== false) {
            bx.beginPath();
            bx.moveTo(cxAt - Math.cos(rot) * size * 0.45, cyAt - Math.sin(rot) * size * 0.45);
            bx.lineTo(cxAt + Math.cos(rot) * size * 0.42, cyAt + Math.sin(rot) * size * 0.42);
            bx.lineWidth = Math.max(0.4, size * 0.04);
            bx.strokeStyle = rgbCss(lighten(rgb, -0.3));
            bx.stroke();
          }
        };
        if (tile) {
          const wx = ((x % W) + W) % W;
          const wy = ((y % H) + H) % H;
          for (const ox of [-W, 0, W])
            for (const oy of [-H, 0, H])
              if (wx + ox + size > 0 && wx + ox - size < W && wy + oy + size > 0 && wy + oy - size < H) drawShape(wx + ox, wy + oy);
        } else drawShape(x, y);
        placedAt.push([x - size, y - size], [x + size, y + size]);
      }
      const box = boxOf(placedAt, 4);
      const m = MEDIA[item.brush ?? 'gouache'];
      if (m?.dry) grainPass(buf, m.dry * (item.grain ?? 1), box);
      const lx = layer.getContext('2d');
      lx.save();
      lx.globalCompositeOperation = item.blend ? BLENDS_IN[item.blend] ?? item.blend : 'source-over';
      if (item.clip) clipTo(lx, item.clip);
      lx.drawImage(buf, 0, 0);
      lx.restore();
    }

    /** A region as an alpha mask over its box (1 inside), for the per-pixel generators. */
    function maskOf(region, box) {
      const c = canvas(box.w, box.h);
      const cx = c.getContext('2d');
      cx.translate(-box.x, -box.y);
      cx.beginPath();
      region.forEach((q, i) => (i ? cx.lineTo(q[0], q[1]) : cx.moveTo(q[0], q[1])));
      cx.closePath();
      cx.fillStyle = '#000';
      cx.fill();
      const d = cx.getImageData(0, 0, box.w, box.h).data;
      const a = new Float32Array(box.w * box.h);
      for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3] / 255;
      return a;
    }

    /** The light as a unit vector (x right, y down, z towards the viewer) from a word, an angle or [x, y(, z)]. */
    function lightOf(v) {
      const [x, y] = dirOf(v ?? 'upper-left', [-0.707, -0.707]);
      const z = Array.isArray(v) && v.length > 2 ? Number(v[2]) : 0.7;
      const n = Math.hypot(x, y, z) || 1;
      return [x / n, y / n, z / n];
    }

    /**
     * Shading by form: the region is read as a sphere, a cylinder (with its `axis`), a plane (`normal`) or folded
     * cloth (`folds`), lit from `light`. The side away from the light darkens (with a core shadow along the turn
     * and reflected light near the far edge), a highlight sits where the light glances back, and the result goes
     * on as a soft wash (`method: soft`, multiply) or as hatching whose pressure follows the shadow (`hatch`).
     */
    function shade(layer, item) {
      const region = item.region;
      if (!region) return notes.push('shade needs a region (a polygon, a path, an ellipse, a circle or a rect).');
      const [x0, y0, x1, y1] = bounds(region);
      const box = boxOf(region, 2);
      const mask = maskOf(region, box);
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      const rx = Math.max(1, (x1 - x0) / 2);
      const ry = Math.max(1, (y1 - y0) / 2);
      const L = lightOf(item.light);
      const form = item.form ?? 'sphere';
      const axis = (((item.axis ?? 90) * Math.PI) / 180);
      const ca = Math.cos(axis);
      const sa = Math.sin(axis);
      const strength = item.strength ?? 0.6;
      const core = item.core ?? 0.25;
      const reflect = item.reflect ?? 0.25;
      const shine = item.highlight === false ? 0 : (item.shine ?? 0.6);
      const folds = item.folds ?? 3;
      const plane = item.normal ? (() => {
        const n = item.normal.map(Number);
        const len = Math.hypot(...n) || 1;
        return n.map((v) => v / len);
      })() : [0, 0, 1];
      const shadowAt = new Float32Array(box.w * box.h);
      const lightAt = new Float32Array(box.w * box.h);
      for (let i = 0; i < shadowAt.length; i++) {
        if (mask[i] < 0.01) continue;
        const x = box.x + (i % box.w);
        const y = box.y + ((i / box.w) | 0);
        const u = (x - cx) / rx;
        const v = (y - cy) / ry;
        let n;
        let edge;
        if (form === 'plane') {
          n = plane;
          edge = 0;
        } else if (form === 'sphere') {
          const r2 = Math.min(0.999, u * u + v * v);
          n = [u, v, Math.sqrt(1 - r2)];
          edge = r2;
        } else {
          // Across the axis: the cylinder turns, along it nothing changes.
          const w = clamp(u * sa - v * ca, -0.999, 0.999);
          const along = u * ca + v * sa;
          if (form === 'fold') {
            const ph = Math.sin(w * Math.PI * folds + Math.sin(along * 2) * 0.6);
            n = [ph * 0.75 * sa, -ph * 0.75 * ca, Math.sqrt(1 - Math.min(0.99, ph * ph * 0.56))];
            edge = 0;
          } else {
            const t = form === 'cone' ? clamp(0.5 - along * 0.5, 0.05, 1) : 1;
            const ww = clamp(w / t, -0.999, 0.999);
            n = [ww * sa, -ww * ca, Math.sqrt(1 - ww * ww)];
            edge = ww * ww;
          }
        }
        const nl = n[0] * L[0] + n[1] * L[1] + n[2] * L[2];
        // Folds turn gently and stay near the light, so their shadow starts sooner than a round form's.
        let dark = form === 'fold' ? 0.75 * smooth(0.9, 0.3, nl) : smooth(0.6, -0.2, nl);
        dark += core * Math.exp(-(((nl + 0.05) / 0.16) ** 2));
        if (nl < 0) dark -= reflect * smooth(0.55, 0.98, edge);
        shadowAt[i] = clamp(dark) * mask[i];
        if (shine) {
          const rz = 2 * nl * n[2] - L[2];
          lightAt[i] = Math.pow(clamp(rz), 12 + 30 * (1 - shine)) * shine * mask[i];
        }
      }
      const method = item.method ?? 'soft';
      const lx = layer.getContext('2d');
      if (method === 'hatch') {
        const angle = ((item.angle ?? 45) * Math.PI) / 180;
        const spacing = Math.max(1.5, item.spacing ?? 6);
        const ux = Math.cos(angle);
        const uy = Math.sin(angle);
        const reach = Math.hypot(x1 - x0, y1 - y0) / 2 + spacing;
        const lines = [];
        for (let o = -reach; o <= reach; o += spacing * (0.85 + random() * 0.3)) {
          const ox = cx - uy * o;
          const oy = cy + ux * o;
          for (const [t0, t1] of spans(region, ox, oy, ux, uy)) {
            const pts = [];
            for (let t = t0; t <= t1; t += 3) {
              const x = ox + ux * t;
              const y = oy + uy * t;
              const bi = (Math.round(y) - box.y) * box.w + (Math.round(x) - box.x);
              const sh = bi >= 0 && bi < shadowAt.length ? shadowAt[bi] : 0;
              pts.push([x, y, sh * strength]);
            }
            // Only where there is shadow to carry: a line breaks off where its side turns to the light.
            let run = [];
            for (const q of pts) {
              if (q[2] > 0.08) run.push(q);
              else if (run.length > 1) {
                lines.push(run);
                run = [];
              } else run = [];
            }
            if (run.length > 1) lines.push(run);
          }
        }
        batch(layer, lines.map((pts) => ({ stroke: item.brush ?? 'pencil', color: item.color ?? '#3a3040', size: item.size ?? 1.6, points: pts, taper: 0.3, generated: true })), { blend: 'multiply' });
      } else {
        const sh = canvas(W, H);
        const sx = sh.getContext('2d');
        const img = sx.createImageData(box.w, box.h);
        const rgb = parseColor(item.color ?? '#2b2238');
        for (let i = 0; i < shadowAt.length; i++) {
          img.data[i * 4] = rgb[0];
          img.data[i * 4 + 1] = rgb[1];
          img.data[i * 4 + 2] = rgb[2];
          img.data[i * 4 + 3] = clamp(shadowAt[i] * strength) * 255;
        }
        sx.putImageData(img, box.x, box.y);
        const soft = item.softness ?? (form === 'fold' ? Math.max(3, rx * 0.04) : 0);
        if (soft) {
          const tmp = canvas(W, H);
          const tx = tmp.getContext('2d');
          tx.filter = `blur(${soft}px)`;
          tx.drawImage(sh, 0, 0);
          sx.clearRect(0, 0, W, H);
          sx.globalCompositeOperation = 'source-over';
          sx.drawImage(tmp, 0, 0);
          sx.globalCompositeOperation = 'destination-in';
          const mk = maskCanvas(region);
          sx.drawImage(mk, 0, 0);
        }
        grainPass(sh, (item.grain ?? 0.5) * (paper.kind === 'none' ? 0 : 1), box);
        lx.save();
        lx.globalCompositeOperation = item.blend ? BLENDS_IN[item.blend] ?? item.blend : 'multiply';
        lx.drawImage(sh, 0, 0);
        lx.restore();
      }
      if (shine) {
        const hl = canvas(W, H);
        const hx = hl.getContext('2d');
        const img = hx.createImageData(box.w, box.h);
        const rgb = parseColor(typeof item.highlight === 'string' ? item.highlight : '#fff6e0');
        for (let i = 0; i < lightAt.length; i++) {
          img.data[i * 4] = rgb[0];
          img.data[i * 4 + 1] = rgb[1];
          img.data[i * 4 + 2] = rgb[2];
          img.data[i * 4 + 3] = clamp(lightAt[i]) * 255;
        }
        hx.putImageData(img, box.x, box.y);
        lx.save();
        lx.globalCompositeOperation = 'screen';
        lx.drawImage(hl, 0, 0);
        lx.restore();
      }
    }

    /** A region as a full-size canvas filled black inside, for clipping a blurred pass back to it. */
    function maskCanvas(region) {
      const c = canvas(W, H);
      const cx = c.getContext('2d');
      cx.beginPath();
      region.forEach((q, i) => (i ? cx.lineTo(q[0], q[1]) : cx.moveTo(q[0], q[1])));
      cx.closePath();
      cx.fillStyle = '#000';
      cx.fill();
      return c;
    }

    /**
     * A cast shadow: the region's silhouette laid on the ground away from the light, from its base (`ground`, the
     * lowest point by default), flattened (`squash`), softer the farther it falls (`blur`). Paint it on a layer
     * below the thing that casts it.
     */
    function cast(layer, item) {
      const region = item.region;
      if (!region) return notes.push('cast needs the region of the thing that casts it.');
      const [, , , y1] = bounds(region);
      const ground = item.ground ?? y1;
      const L = lightOf(item.light);
      const squash = item.squash ?? 0.35;
      const lean = item.lean ?? -L[0] / Math.max(0.2, L[2]);
      const pts = region.map(([x, y]) => {
        const h = Math.max(0, ground - y);
        return [x + h * lean * (item.length ?? 0.8), ground + h * squash * (L[1] < 0 ? 1 : -0.4)];
      });
      const c = canvas(W, H);
      const cx = c.getContext('2d');
      cx.filter = `blur(${item.blur ?? 6}px)`;
      cx.beginPath();
      pts.forEach((q, i) => (i ? cx.lineTo(q[0], q[1]) : cx.moveTo(q[0], q[1])));
      cx.closePath();
      cx.fillStyle = rgbCss(parseColor(item.color ?? '#2b2238'));
      cx.globalAlpha = clamp(item.strength ?? 0.45);
      cx.fill();
      const lx = layer.getContext('2d');
      lx.save();
      lx.globalCompositeOperation = item.blend ? BLENDS_IN[item.blend] ?? item.blend : 'multiply';
      lx.drawImage(c, 0, 0);
      lx.restore();
    }

    /**
     * Textures made from noise, inside a region: wood grain, stone, marble, bark, cloth weave, clouds, water
     * ripples or plain grain, between `color` and `color2`, at a `scale` in px and turned by `angle`.
     */
    function texture(layer, item) {
      const region = item.region ?? full;
      const box = boxOf(region, 1);
      const mask = maskOf(region, box);
      const kind = item.texture;
      const scale = Math.max(2, item.scale ?? 40);
      const ang = ((item.angle ?? 0) * Math.PI) / 180;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const n1 = noise2(Math.floor(random() * 1e6));
      const n2 = noise2(Math.floor(random() * 1e6));
      const c1 = parseColor(item.color ?? '#6b4a2e');
      const c2 = parseColor(item.color2 ?? '#a07a52');
      const strength = item.strength ?? 0.8;
      const known = ['wood', 'stone', 'marble', 'bark', 'cloth', 'clouds', 'water', 'grain'];
      if (!known.includes(kind)) return notes.push(`No texture "${kind}"; known: ${known.join(', ')}.`);
      const c = canvas(W, H);
      const cx = c.getContext('2d');
      const img = cx.createImageData(box.w, box.h);
      const fb = (n, x, y, cell, oct) => fbm(n, x, y, cell, oct, W, H, tile);
      for (let i = 0; i < mask.length; i++) {
        if (mask[i] < 0.01) continue;
        const px = box.x + (i % box.w);
        const py = box.y + ((i / box.w) | 0);
        const x = px * ca + py * sa;
        const y = -px * sa + py * ca;
        let v;
        switch (kind) {
          case 'wood':
            // Broad bands of growth, broken by the fine streaks that run with the grain.
            v = 0.5 + 0.5 * Math.sin(((y + fb(n1, x * 0.35, y, scale * 3, 3) * scale * 2.4) / scale) * Math.PI * 0.8);
            v = v * 0.45 + 0.55 * smooth(0.25, 0.75, fb(n2, x * 0.06, y * 1.2, scale * 0.3, 3));
            break;
          case 'marble':
            v = 0.5 + 0.5 * Math.sin((x / scale + 5 * fb(n1, px, py, scale * 2, 4)) * Math.PI);
            v = Math.pow(v, 3);
            break;
          case 'bark':
            v = 0.5 + 0.5 * Math.sin((x / scale) * Math.PI * 2 + 6 * fb(n1, x * 0.6, y * 0.08, scale, 3));
            v = smooth(0.2, 0.8, v) * 0.85 + 0.15 * fb(n2, px, py, scale * 0.3, 2);
            break;
          case 'cloth':
            v = 0.5 + 0.22 * (Math.sin((x / scale) * Math.PI * 8) + Math.sin((y / scale) * Math.PI * 8)) + 0.25 * (fb(n1, px, py, scale, 2) - 0.5);
            break;
          case 'clouds':
            v = smooth(0.38, 0.78, fb(n1, px, py, scale * 3, 5));
            break;
          case 'water':
            v = 0.5 + 0.5 * Math.sin((y / scale + 1.4 * fb(n1, x * 0.35, y * 1.2, scale * 1.5, 3)) * Math.PI * 2);
            v = smooth(0.55, 0.95, v);
            break;
          case 'stone': {
            const f = fb(n1, px, py, scale, 4);
            v = smooth(0.3, 0.75, f);
            v = v * 0.8 + 0.2 * fb(n2, px, py, scale * 0.18, 2);
            if (Math.abs(fb(n2, px, py, scale * 2.2, 3) - 0.5) < 0.005) v *= 0.35;
            break;
          }
          default:
            v = fb(n1, px, py, scale * 0.25, 2);
        }
        const rgb = mix(c1, c2, clamp(v));
        img.data[i * 4] = rgb[0];
        img.data[i * 4 + 1] = rgb[1];
        img.data[i * 4 + 2] = rgb[2];
        img.data[i * 4 + 3] = clamp(mask[i] * strength * (item.byValue ? v : 1)) * 255;
      }
      cx.putImageData(img, box.x, box.y);
      grainPass(c, (item.grain ?? 0.4) * (paper.kind === 'none' ? 0 : 1), box);
      const lx = layer.getContext('2d');
      lx.save();
      lx.globalCompositeOperation = item.blend ? BLENDS_IN[item.blend] ?? item.blend : 'source-over';
      lx.globalAlpha = clamp(item.opacity ?? 1);
      lx.drawImage(c, 0, 0);
      lx.restore();
    }


    const fx = createEffects({
      W, H, tile, seed, random, paper, full, stroke, fill, clipTo, dirOf, bounds, inside, boxOf, resample, polyOf, shapePolygon, regionPolygons, plain, outOfBounds,
    });
    const org = createOrganic({ W, H, seed, canvas, fill, stroke, dabs: fx.dabs, dropShadow: fx.dropShadow, glaze: fx.glaze, dirOf, clipTo, outOfBounds });

    function ridge(layer, item, relief) {
      if (item.relief === false || (item.opacity ?? 1) <= 0) return fx.ridge(layer,item);
      relief ??= typeof reliefOf === 'function' ? reliefOf(layer) : null;
      if (!relief) return fx.ridge(layer,item);
      // Recover the actual painted skyline, including seeded crags and snow, without
      // repeating the landscape generator's RNG or mistaking the backdrop for rock.
      const plate = canvas(W,H);
      fx.ridge(plate,item);
      layer.getContext('2d').drawImage(plate,0,0);
      const data = plate.getContext('2d').getImageData(0,0,W,H).data;
      const skyline = [], bottom = [];
      // Keep the ends of each run at pixel edges; a centreline through column
      // centres would drop the last painted column and shave off steep ledges.
      const extend = (edge, x, y) => {
        const last = edge.at(-1);
        if (last && last[0] === x && last[1] === y) last[0]++;
        else edge.push([x,y],[x+1,y]);
      };
      for (let x=0;x<W;x++) {
        let y=0, b=H-1;
        while (y<H && !data[(y*W+x)*4+3]) y++;
        if (y===H) continue;
        while (b>y && !data[(b*W+x)*4+3]) b--;
        extend(skyline,x,y); extend(bottom,x,b+1);
      }
      if (skyline.length < 2) return;
      const silhouette = skyline.concat(bottom.reverse());
      relief.withClip(null, () => relief.poly(silhouette,{
        z:item.z ?? -0.2, inflate:item.inflate ?? 0.46, roughness:item.roughness ?? 0.86, bevel:item.bevel ?? Math.max(5,H*0.12),
      }), (x,y) => data[(Math.floor(y)*W+Math.floor(x))*4+3] > 0);
    }

    return { W, H, seed, random, paper, stroke, ...fx, ridge, fill, inside, image, strands, scatter, shade, cast, texture, org, inkRibbon, paintMaterial, outOfBounds, cutKey };
  }
