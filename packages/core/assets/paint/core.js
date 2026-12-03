// Favilla paint engine — core utilities: RNG, noise, colour, canvases, paper, brush tips, media presets, paths & transforms.
  // ---------- random numbers and noise ----------

  function rng(seed) {
    let a = seed >>> 0 || 1;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * Smooth gradient noise in [0, 1]; with a period it wraps, so textures made from it tile. Gradient noise, not
   * value noise: value noise shows its grid as blocks, which read as pixels in paper and washes.
   */
  function noise2(seed) {
    const r = rng(seed);
    const perm = new Uint16Array(512);
    const gx = new Float32Array(256);
    const gy = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      perm[i] = i;
      const a = r() * Math.PI * 2;
      gx[i] = Math.cos(a);
      gy[i] = Math.sin(a);
    }
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      const t = perm[i];
      perm[i] = perm[j];
      perm[j] = t;
    }
    for (let i = 0; i < 256; i++) perm[i + 256] = perm[i];
    const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
    const wrap = (v, p) => (p ? ((v % p) + p) % p : v) & 255;
    const dot = (h, dx, dy) => gx[h] * dx + gy[h] * dy;
    return (x, y, px = 0, py = 0) => {
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const fx = x - x0;
      const fy = y - y0;
      const left = wrap(x0, px), right = wrap(x0 + 1, px);
      const top = perm[wrap(y0, py)], bottom = perm[wrap(y0 + 1, py)];
      const u = fade(fx);
      const v = fade(fy);
      const n00 = dot(perm[left + top], fx, fy);
      const n10 = dot(perm[right + top], fx - 1, fy);
      const n01 = dot(perm[left + bottom], fx, fy - 1);
      const n11 = dot(perm[right + bottom], fx - 1, fy - 1);
      const nx0 = n00 + (n10 - n00) * u;
      const nx1 = n01 + (n11 - n01) * u;
      // Gradient noise lies within about ±0.7: spread to [0, 1].
      return clamp(0.5 + (nx0 + (nx1 - nx0) * v) * 0.72);
    };
  }

  /** Fractal sum of noise octaves at a base cell size (px); periodic over w×h when tiling. */
  function fbm(n, x, y, cell = 1, octaves = 4, w, h, tile) {
    let sum = 0;
    let amp = 0.5;
    let norm = 0;
    let f = 1 / Math.max(1e-4, cell);
    const oct = Math.max(1, octaves | 0);
    for (let o = 0; o < oct; o++) {
      const px = tile ? Math.max(1, Math.round(w * f)) : 0;
      const py = tile ? Math.max(1, Math.round(h * f)) : 0;
      sum += amp * n(x * (tile ? px / w : f), y * (tile ? py / h : f), px, py);
      norm += amp;
      amp *= 0.5;
      f *= 2;
    }
    return sum / norm;
  }

  /** Edge-clamped Gaussian blur so blurring full-bleed skies/clouds never pulls dark transparent borders inward. */
  function blurClamped(src, radius) {
    const r = Number(radius);
    if (!(r > 0)) return src;
    const W = src.width, H = src.height;
    const pad = Math.min(Math.max(W, H), Math.ceil(r * 2.5) + 4);
    const big = canvas(W + pad * 2, H + pad * 2);
    const bx = big.getContext('2d');
    bx.drawImage(src, pad, pad);
    bx.drawImage(src, 0, 0, W, 1, pad, 0, W, pad);
    bx.drawImage(src, 0, H - 1, W, 1, pad, pad + H, W, pad);
    bx.drawImage(src, 0, 0, 1, H, 0, pad, pad, H);
    bx.drawImage(src, W - 1, 0, 1, H, pad + W, pad, pad, H);
    bx.drawImage(src, 0, 0, 1, 1, 0, 0, pad, pad);
    bx.drawImage(src, W - 1, 0, 1, 1, pad + W, 0, pad, pad);
    bx.drawImage(src, 0, H - 1, 1, 1, 0, pad + H, pad, pad);
    bx.drawImage(src, W - 1, H - 1, 1, 1, pad + W, pad + H, pad, pad);
    const res = canvas(W, H);
    const rx = res.getContext('2d');
    rx.filter = `blur(${r}px)`;
    rx.drawImage(big, -pad, -pad);
    return res;
  }

  const clamp = (v, a = 0, b = 1) => {
    const n = Number(v);
    return !Number.isFinite(n) ? a : n < a ? a : n > b ? b : n;
  };
  const smooth = (a, b, v) => {
    const t = clamp((v - a) / (b - a));
    return t * t * (3 - 2 * t);
  };

  // ---------- colour ----------

  function parseColor(c, fallback = [0, 0, 0, 1]) {
    if (Array.isArray(c)) return [c[0], c[1], c[2], c[3] ?? 1];
    if (typeof c !== 'string') return fallback;
    const s = c.trim();
    let m = /^#([0-9a-f]{3,8})$/i.exec(s);
    if (m) {
      let h = m[1];
      if (h.length <= 4) h = [...h].map((x) => x + x).join('');
      const n = parseInt(h.slice(0, 6), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1];
    }
    m = /^rgba?\(([^)]+)\)$/i.exec(s);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p[3] ?? 1];
    }
    // Anything else CSS knows (names, oklch, hsl): let a canvas read it.
    const cx = document.createElement('canvas').getContext('2d');
    cx.fillStyle = '#000';
    cx.fillStyle = s;
    cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  }
  const rgbCss = ([r, g, b], a = 1) => `rgba(${r | 0},${g | 0},${b | 0},${a})`;
  const mixRgb = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

  function srgbToLinear(v) {
    const x = clamp(v / 255, 0, 1);
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  }
  function linearToSrgbByte(v) {
    const x = Math.max(0, Math.min(1, v));
    const s = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
    return Math.round(clamp(s * 255, 0, 255));
  }
  function rgbToOklab([r, g, b]) {
    const lr = srgbToLinear(r), lg = srgbToLinear(g), lb = srgbToLinear(b);
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    return [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
  }
  function oklabToRgb([L, a, b]) {
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    const l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
    return [
      linearToSrgbByte(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
      linearToSrgbByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
      linearToSrgbByte(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s),
    ];
  }
  /**
   * Perceptual OKLab + subtractive Kubelka-Munk yellow-blue green-transmittance pigment mixer:
   * avoids muddy grey midtones when blending warm+cool glazes and turns blue+yellow into lush painterly green.
   */
  function mixPigmentRgb(c1, c2, t) {
    const u = clamp(t, 0, 1);
    if (u <= 0) return [c1[0], c1[1], c1[2]];
    if (u >= 1) return [c2[0], c2[1], c2[2]];
    const [L1, a1, b1] = rgbToOklab(c1);
    const [L2, a2, b2] = rgbToOklab(c2);
    const bell = 4 * u * (1 - u);
    // Physical subtractive pigment overlap: yellow (+b) + blue (-b) share green transmittance (-a).
    const y1 = Math.max(0, b1 - 0.03), bl1 = Math.max(0, -b1 - 0.03);
    const y2 = Math.max(0, b2 - 0.03), bl2 = Math.max(0, -b2 - 0.03);
    const greenTrans = Math.min(0.16, (y1 * bl2 + y2 * bl1) * 2.1) * bell;
    let L = L1 + (L2 - L1) * u - greenTrans * 0.22;
    let a = a1 + (a2 - a1) * u - greenTrans;
    let b = b1 + (b2 - b1) * u + greenTrans * 0.32;
    // Preserve midtone chroma when two chromatic pigments sit far apart in hue (preventing grey cancellation).
    const ch1 = Math.hypot(a1, b1), ch2 = Math.hypot(a2, b2);
    const curCh = Math.hypot(a, b);
    const targetCh = (ch1 + (ch2 - ch1) * u) * 0.88;
    if (ch1 > 0.04 && ch2 > 0.04 && curCh > 1e-4 && curCh < targetCh) {
      const lift = 1 + ((targetCh - curCh) / curCh) * 0.55 * bell;
      a *= lift;
      b *= lift;
    }
    return oklabToRgb([L, a, b]);
  }

  function rgbToHsl(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h / 6, s, l];
  }
  function hslToRgb(h, s, l) {
    if (s === 0) return [l * 255, l * 255, l * 255];
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const f = (t) => {
      t = ((t % 1) + 1) % 1;
      return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
    };
    return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
  }

  // ---------- canvases ----------

  function canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  /** A blur of the alpha channel (box blur three times, close to a gaussian), wrapping when tiling. */
  function blurAlpha(a, w, h, r, tile) {
    r = Math.round(Number(r) || 0);
    if (r < 1) return a;
    const tmp = new Float32Array(a.length);
    const pass = (src, dst, horizontal) => {
      const n = horizontal ? w : h;
      const lines = horizontal ? h : w;
      const k = 1 / (2 * r + 1);
      for (let line = 0; line < lines; line++) {
        const idx = (i) => (horizontal ? line * w + i : i * w + line);
        const get = (i) => (tile ? src[idx(((i % n) + n) % n)] : src[idx(i < 0 ? 0 : i >= n ? n - 1 : i)]);
        let acc = 0;
        for (let i = -r; i <= r; i++) acc += get(i);
        for (let i = 0; i < n; i++) {
          dst[idx(i)] = acc * k;
          acc += get(i + r + 1) - get(i - r);
        }
      }
    };
    let src = a;
    for (let i = 0; i < 3; i++) {
      pass(src, tmp, true);
      const out = new Float32Array(a.length);
      pass(tmp, out, false);
      src = out;
    }
    return src;
  }

  // ---------- paper ----------

  const PAPERS = {
    none: { cell: 0, depth: 0, color: null },
    smooth: { cell: 3, depth: 0.25, octaves: 3, color: '#f8f6f1' },
    'hot-press': { cell: 3, depth: 0.3, octaves: 3, color: '#f7f4ec' },
    'cold-press': { cell: 7, depth: 0.6, octaves: 4, color: '#f6f1e6' },
    rough: { cell: 12, depth: 0.85, octaves: 5, color: '#f3eee2' },
    canvas: { cell: 0, depth: 0.7, weave: 5, color: '#efe8da' },
    kraft: { cell: 5, depth: 0.55, octaves: 4, color: '#c9a77c', fibres: true },
    newsprint: { cell: 2, depth: 0.35, octaves: 2, color: '#e9e4d6', fibres: true },
  };

  /** The paper's tooth as heights in [0, 1], and its look: its colour lit from the upper left by its own relief. */
  function makePaper(W, H, spec, tile, seed) {
    const kind = PAPERS[spec.type ?? 'cold-press'] ? (spec.type ?? 'cold-press') : 'cold-press';
    const p = PAPERS[kind];
    const height = new Float32Array(W * H);
    const n = noise2(seed * 7 + 1);
    const n2 = noise2(seed * 13 + 5);
    const depth = (spec.grain ?? 1) * p.depth;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let v;
        if (p.weave) {
          const sx = tile ? W / (2 * Math.max(1, Math.round(W / (2 * p.weave)))) : p.weave;
          const sy = tile ? H / (2 * Math.max(1, Math.round(H / (2 * p.weave)))) : p.weave;
          const u = Math.sin((x / sx) * Math.PI);
          const t = Math.sin((y / sy) * Math.PI);
          v = 0.5 + 0.25 * (Math.abs(u) * (Math.floor(y / sy) % 2 ? 1 : 0.6) + Math.abs(t) * (Math.floor(x / sx) % 2 ? 0.6 : 1)) / 2 + 0.25 * (fbm(n, x, y, 3, 2, W, H, tile) - 0.5);
        } else if (p.cell) {
          v = fbm(n, x, y, p.cell, p.octaves, W, H, tile);
          if (p.fibres) v = 0.75 * v + 0.25 * fbm(n2, x * 0.25, y * 4, 6, 2, W * 0.25, H * 4, tile);
        } else v = 0.5;
        height[y * W + x] = clamp(0.5 + (v - 0.5) * 1.8);
      }
    }
    const look = canvas(W, H);
    const base = spec.color ?? p.color;
    if (base && kind !== 'none') {
      const [r, g, b] = parseColor(base);
      const cx = look.getContext('2d');
      const img = cx.createImageData(W, H);
      const d = img.data;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const xl = tile ? (x - 1 + W) % W : Math.max(0, x - 1);
          const yu = tile ? (y - 1 + H) % H : Math.max(0, y - 1);
          // Light from the upper left: slopes facing it are lighter, held low so the paper reads as paper, not relief.
          const slope = height[i] - (height[y * W + xl] + height[yu * W + x]) / 2;
          const shade = 1 + depth * 0.1 * clamp(slope * 4, -1, 1) - depth * 0.03 * (1 - height[i]);
          d[i * 4] = clamp(r * shade, 0, 255);
          d[i * 4 + 1] = clamp(g * shade, 0, 255);
          d[i * 4 + 2] = clamp(b * shade, 0, 255);
          d[i * 4 + 3] = 255;
        }
      }
      cx.putImageData(img, 0, 0);
    }
    return { kind, height, look, depth, has: !!base && kind !== 'none' };
  }

  // ---------- brush tips ----------

  const TIP = 128;
  const tipCache = new Map();

  /** A tip's mask: alpha in a TIP×TIP canvas, drawn once per kind (and variant for textured tips). */
  function tipMask(kind, variant = 0) {
    const key = `${kind}:${variant}`;
    if (tipCache.has(key)) return tipCache.get(key);
    const c = canvas(TIP, TIP);
    const cx = c.getContext('2d');
    const img = cx.createImageData(TIP, TIP);
    const d = img.data;
    const n = noise2(97 + variant * 31 + kind.length * 7);
    const r = TIP / 2;
    for (let y = 0; y < TIP; y++) {
      for (let x = 0; x < TIP; x++) {
        const dx = (x + 0.5 - r) / r;
        const dy = (y + 0.5 - r) / r;
        const dist = Math.hypot(dx, dy);
        let a = 0;
        switch (kind) {
          case 'hard':
            a = 1 - smooth(0.86, 1, dist);
            break;
          case 'soft':
            a = Math.exp(-dist * dist * 3.2) * (dist < 1 ? 1 : 0);
            break;
          case 'ink': {
            // Crisp, its rim a little ragged as ink catches the paper.
            const edge = 0.9 + 0.1 * (n(x / 9, y / 9) - 0.5);
            a = 1 - smooth(edge - 0.06, edge, dist);
            break;
          }
          case 'grain': {
            const g = n(x / 3, y / 3);
            a = (1 - smooth(0.55, 1, dist)) * smooth(0.25, 0.75, g + 0.2 * (1 - dist));
            break;
          }
          case 'chalk': {
            const wob = 0.75 + 0.35 * (n(Math.atan2(dy, dx) * 2 + 9, 3) - 0.5);
            const g = n(x / 4, y / 4);
            a = (1 - smooth(wob - 0.25, wob, dist)) * smooth(0.2, 0.7, g + 0.15);
            break;
          }
          case 'flat': {
            // A chisel: wide across, thin along, with soft ends.
            const ax = Math.abs(dx);
            const ay = Math.abs(dy);
            a = (1 - smooth(0.85, 1, ax)) * (1 - smooth(0.2, 0.32, ay));
            break;
          }
          case 'bristle': {
            // Separate hairs across the width, each a little different in strength.
            const hairs = 13;
            const ax = (dx + 1) / 2;
            const hair = Math.floor(ax * hairs);
            const local = ax * hairs - hair;
            const strength = 0.55 + 0.45 * n(hair * 3.7 + variant, 1.3);
            const along = 1 - smooth(0.55, 0.95, Math.abs(dy));
            a = (1 - smooth(0.3, 0.5, Math.abs(local - 0.5))) * strength * along * (Math.abs(dx) < 1 ? 1 : 0);
            break;
          }
          case 'wet':
            a = Math.exp(-dist * dist * 2.2) * (0.8 + 0.4 * (n(x / 11, y / 11) - 0.5)) * (dist < 1 ? 1 : 0);
            break;
          default:
            a = dist < 1 ? 1 : 0;
        }
        d[(y * TIP + x) * 4 + 3] = clamp(a) * 255;
        d[(y * TIP + x) * 4] = d[(y * TIP + x) * 4 + 1] = d[(y * TIP + x) * 4 + 2] = 255;
      }
    }
    cx.putImageData(img, 0, 0);
    tipCache.set(key, c);
    return c;
  }

  // ---------- media ----------

  /**
   * What each medium is: its tip, how its size and flow follow pressure, how close its dabs sit, whether paper
   * grain shows through (dry), whether it is wet (watercolour), whether one stroke stays flat (marker), and how it
   * meets what is under it.
   */
  const MEDIA = {
    pencil: { tremor: 0.18, tip: 'grain', flow: 0.62, sizeP: 0.35, spacing: 0.1, dry: 0.9, blend: 'multiply', jitter: 0.06, taper: 0.2, variants: 4, wobble: 0.05 },
    graphite: { tremor: 0.18, tip: 'grain', flow: 0.7, sizeP: 0.4, spacing: 0.1, dry: 0.8, blend: 'multiply', jitter: 0.06, taper: 0.15, variants: 4, wobble: 0.06 },
    ink: { tremor: 0.10, tip: 'ink', flow: 1, sizeP: 0.75, spacing: 0.06, dry: 0.05, blend: 'source-over', taper: 0.18, wobble: 0.05 },
    pen: { tremor: 0.06, tip: 'hard', flow: 1, sizeP: 0.12, spacing: 0.08, dry: 0.08, blend: 'source-over', taper: 0.04, wobble: 0.03 },
    brushpen: { tremor: 0.12, tip: 'ink', flow: 0.95, sizeP: 1, spacing: 0.05, dry: 0.15, blend: 'source-over', taper: 0.35, wobble: 0.08, dryBrush: 0.5 },
    marker: { tip: 'flat', flow: 0.42, sizeP: 0.1, spacing: 0.06, dry: 0.12, blend: 'multiply', flat: true, fixedAngle: -0.6, pool: 0.35 },
    highlighter: { tip: 'flat', flow: 0.35, sizeP: 0, spacing: 0.06, dry: 0, blend: 'multiply', flat: true, fixedAngle: -1.2, pool: 0.2 },
    watercolor: { tip: 'wet', flow: 0.5, sizeP: 0.45, spacing: 0.1, dry: 0, blend: 'multiply', wet: true, taper: 0.1, wobble: 0.12 },
    gouache: { tip: 'soft', flow: 0.92, sizeP: 0.3, spacing: 0.05, dry: 0.25, blend: 'source-over', hairs: 16, hairSpread: 0.9, hairVary: 0.12 },
    oil: { tip: 'soft', flow: 0.95, sizeP: 0.25, spacing: 0.04, dry: 0.2, blend: 'source-over', hairs: 22, hairSpread: 1, hairVary: 0.35, colourVary: 20 },
    pastel: { tip: 'chalk', flow: 0.75, sizeP: 0.3, spacing: 0.1, dry: 1, blend: 'source-over', jitter: 0.12, variants: 6, wobble: 0.1 },
    chalk: { tip: 'chalk', flow: 0.8, sizeP: 0.25, spacing: 0.11, dry: 1.1, blend: 'source-over', jitter: 0.15, variants: 6, wobble: 0.12 },
    charcoal: { tremor: 0.7, tip: 'chalk', flow: 0.7, sizeP: 0.4, spacing: 0.09, dry: 0.95, blend: 'multiply', jitter: 0.1, variants: 6, wobble: 0.12 },
    crayon: { tip: 'grain', flow: 0.9, sizeP: 0.2, spacing: 0.07, dry: 1.25, blend: 'source-over', jitter: 0.06, variants: 4, wobble: 0.06 },
    airbrush: { tip: 'soft', flow: 0.16, sizeP: 0.3, spacing: 0.06, dry: 0, blend: 'source-over' },
    soft: { tip: 'soft', flow: 0.25, sizeP: 0.5, spacing: 0.1, dry: 0, blend: 'source-over' },
    eraser: { tip: 'soft', flow: 0.6, sizeP: 0.4, spacing: 0.08, dry: 0, blend: 'destination-out' },
  };

  /** Points [x, y, pressure?] along a smooth curve through them, one every `step` px, pressure carried along. */
  function resample(points, step, closed, curve = true) {
    if (points && points.straight) curve = false;
    const P = points.map((p) => ({ x: p[0], y: p[1], p: p[2] ?? 0.7 }));
    if (P.length === 1) return [{ ...P[0], angle: 0 }];
    if (closed) P.push(P[0]);
    // Catmull-Rom through the points, then even steps along its length.
    const dense = [];
    for (let i = 0; i < P.length - 1; i++) {
      const p0 = P[Math.max(0, i - 1)];
      const p1 = P[i];
      const p2 = P[i + 1];
      const p3 = P[Math.min(P.length - 1, i + 2)];
      const seg = Math.max(2, Math.ceil(Math.hypot(p2.x - p1.x, p2.y - p1.y) / 2));
      for (let s = 0; s < seg; s++) {
        const t = s / seg;
        const t2 = t * t;
        const t3 = t2 * t;
        // Straight segments keep their corners (a box ruled by hand); a curve runs through the points.
        const cr = curve ? (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3) : (a, b, c) => b + (c - b) * t;
        dense.push({ x: cr(p0.x, p1.x, p2.x, p3.x), y: cr(p0.y, p1.y, p2.y, p3.y), p: p1.p + (p2.p - p1.p) * t });
      }
    }
    dense.push(P[P.length - 1]);
    const out = [];
    let carry = 0;
    for (let i = 0; i < dense.length - 1; i++) {
      const a = dense[i];
      const b = dense[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      let d = carry;
      while (d < len) {
        const t = d / len;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, p: a.p + (b.p - a.p) * t, angle });
        d += step;
      }
      carry = d - len;
    }
    if (!out.length) out.push({ ...dense[0], angle: 0 });
    return out;
  }

  // ---------- geometry: paths, shapes, groups and symbols ----------

  // Heads use corner cutting; figure and creature paths interpolate their control points at fixed pixel spacing.
  function smoothPoints(pts, closed, tension, passes, spacing) {
    if (!pts?.length) return [];
    if (spacing !== undefined) return resample(pts, spacing, closed).map(q => [q.x, q.y]);
    if (pts.length < 3) return pts;
    let cur = pts.map(p => p.slice(0, 2));
    const t = clamp(tension) * 0.5, u = 1 - t;
    for (let pass = 0; pass < passes; pass++) {
      const next = closed ? [] : [cur[0]];
      for (let i = 0; i < cur.length - (closed ? 0 : 1); i++) {
        const a = cur[i], b = cur[(i + 1) % cur.length];
        next.push([u*a[0]+t*b[0], u*a[1]+t*b[1]], [t*a[0]+u*b[0], t*a[1]+u*b[1]]);
      }
      if (!closed) next.push(cur[cur.length - 1]);
      cur = next;
    }
    return cur;
  }
  function smoothClosedPts(pts, tension = 0.5, passes = 2, spacing) {
    return smoothPoints(pts, true, tension, passes, spacing);
  }
  function smoothOpenPts(pts, tension = 0.5, passes = 2, spacing) {
    return smoothPoints(pts, false, tension, passes, spacing);
  }
  const sampleClosed = (pts, spacing = 3) => smoothClosedPts(pts, 0.5, 0, spacing);
  const sampleOpen = (pts, spacing = 2.5) => smoothOpenPts(pts, 0.5, 0, spacing);
  function solveTwoBone2D(a, b, l1, l2, bendSign = 1, min = Math.abs(l1-l2), max = l1+l2) {
    const dx = b[0]-a[0], dy = b[1]-a[1], raw = Math.hypot(dx, dy);
    const ux = raw ? dx/raw : 1, uy = raw ? dy/raw : 0;
    const d = clamp(raw, Math.min(min, max), max);
    const along = d ? clamp((l1*l1 + d*d - l2*l2)/(2*d), -l1, l1) : 0;
    const across = Math.sqrt(Math.max(0, l1*l1 - along*along)) * Math.sign(bendSign);
    return { mid: [a[0]+ux*along-uy*across, a[1]+uy*along+ux*across], end: [a[0]+ux*d, a[1]+uy*d] };
  }

  /**
   * SVG path data (M L H V C S Q T A Z, absolute and relative) to polylines, one per subpath, curves and arcs
   * sampled every `step` px. A subpath closed with Z is marked closed.
   */
  const pathArity = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
  function pathPoints(d, step = 3, strict = false) {
    if (strict && (!/^\s*[Mm]/.test(d) || /[^MmLlHhVvCcSsQqTtAaZzEe\d+.,\s-]/.test(d))) return [];
    const tokens = String(d).match(/[a-df-zA-DF-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
    const subs = [];
    let cur = [];
    let x = 0;
    let y = 0;
    let sx = 0;
    let sy = 0;
    let cmd = '';
    let lastC = null;
    let lastQ = null;
    let i = 0;
    const num = () => Number(tokens[i++] ?? 0);
    const push = (px, py) => cur.push([px, py]);
    const cubic = (x1, y1, x2, y2, x3, y3) => {
      const n = Math.max(4, Math.ceil((Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2)) / step));
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        const u = 1 - t;
        push(u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
      }
    };
    const quad = (x1, y1, x2, y2) => {
      const n = Math.max(4, Math.ceil((Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1)) / step));
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        const u = 1 - t;
        push(u * u * x + 2 * u * t * x1 + t * t * x2, u * u * y + 2 * u * t * y1 + t * t * y2);
      }
    };
    // The endpoint form of an elliptical arc to its centre form (SVG 1.1, appendix F.6.5), then sampled.
    const arc = (rx, ry, deg, large, sweep, x2, y2) => {
      if (!rx || !ry) return push(x2, y2);
      const phi = (deg * Math.PI) / 180;
      const cos = Math.cos(phi);
      const sin = Math.sin(phi);
      const dx = (x - x2) / 2;
      const dy = (y - y2) / 2;
      const x1p = cos * dx + sin * dy;
      const y1p = -sin * dx + cos * dy;
      rx = Math.abs(rx);
      ry = Math.abs(ry);
      const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
      if (lam > 1) {
        rx *= Math.sqrt(lam);
        ry *= Math.sqrt(lam);
      }
      const top = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
      const co = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, top / (rx * rx * y1p * y1p + ry * ry * x1p * x1p)));
      const cxp = (co * rx * y1p) / ry;
      const cyp = (-co * ry * x1p) / rx;
      const cx = cos * cxp - sin * cyp + (x + x2) / 2;
      const cy = sin * cxp + cos * cyp + (y + y2) / 2;
      const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
      const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
      let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
      if (!sweep && dt > 0) dt -= Math.PI * 2;
      else if (sweep && dt < 0) dt += Math.PI * 2;
      const n = Math.max(4, Math.ceil((Math.abs(dt) * Math.max(rx, ry)) / step));
      for (let k = 1; k <= n; k++) {
        const t = t1 + (dt * k) / n;
        push(cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos);
      }
    };
    while (i < tokens.length) {
      if (/^[a-zA-Z]$/.test(tokens[i])) cmd = tokens[i++];
      else if (!cmd) {
        if (strict) return [];
        i++;
        continue;
      }
      const rel = cmd === cmd.toLowerCase();
      const C = cmd.toUpperCase();
      if (strict) {
        const count = pathArity[C];
        if (count === undefined || i + count > tokens.length) return [];
        for (let j = i; j < i + count; j++) if (!Number.isFinite(Number(tokens[j]))) return [];
      }
      const ox = rel ? x : 0;
      const oy = rel ? y : 0;
      if (C === 'Z') {
        if (cur.length) {
          push(sx, sy);
          cur.closed = true;
          subs.push(cur);
        }
        cur = [];
        x = sx;
        y = sy;
        cmd = '';
        continue;
      }
      if (C === 'M') {
        if (cur.length > 1) subs.push(cur);
        x = ox + num();
        y = oy + num();
        sx = x;
        sy = y;
        cur = [[x, y]];
        cmd = rel ? 'l' : 'L';
        lastC = lastQ = null;
        continue;
      }
      if (!cur.length) cur = [[x, y]];
      if (C === 'L') {
        x = ox + num();
        y = oy + num();
        push(x, y);
        lastC = lastQ = null;
      } else if (C === 'H') {
        x = (rel ? x : 0) + num();
        push(x, y);
        lastC = lastQ = null;
      } else if (C === 'V') {
        y = (rel ? y : 0) + num();
        push(x, y);
        lastC = lastQ = null;
      } else if (C === 'C') {
        const x1 = ox + num(), y1 = oy + num(), x2 = ox + num(), y2 = oy + num(), x3 = ox + num(), y3 = oy + num();
        cubic(x1, y1, x2, y2, x3, y3);
        lastC = [x2, y2];
        lastQ = null;
        x = x3;
        y = y3;
      } else if (C === 'S') {
        const x1 = lastC ? 2 * x - lastC[0] : x;
        const y1 = lastC ? 2 * y - lastC[1] : y;
        const x2 = ox + num(), y2 = oy + num(), x3 = ox + num(), y3 = oy + num();
        cubic(x1, y1, x2, y2, x3, y3);
        lastC = [x2, y2];
        lastQ = null;
        x = x3;
        y = y3;
      } else if (C === 'Q') {
        const x1 = ox + num(), y1 = oy + num(), x2 = ox + num(), y2 = oy + num();
        quad(x1, y1, x2, y2);
        lastQ = [x1, y1];
        lastC = null;
        x = x2;
        y = y2;
      } else if (C === 'T') {
        const x1 = lastQ ? 2 * x - lastQ[0] : x;
        const y1 = lastQ ? 2 * y - lastQ[1] : y;
        const x2 = ox + num(), y2 = oy + num();
        quad(x1, y1, x2, y2);
        lastQ = [x1, y1];
        lastC = null;
        x = x2;
        y = y2;
      } else if (C === 'A') {
        const rx = num(), ry = num(), deg = num(), large = num(), sweep = num(), x2 = ox + num(), y2 = oy + num();
        arc(rx, ry, deg, large ? 1 : 0, sweep ? 1 : 0, x2, y2);
        x = x2;
        y = y2;
        lastC = lastQ = null;
      } else i++;
    }
    if (cur.length > 1) subs.push(cur);
    return subs;
  }
  const polyOf = (v) => (typeof v === 'string' ? (pathPoints(v)[0] ?? []) : v);

  /** Outlines of the simple shapes an item may name instead of points or a region. */
  function shapePolygon(item) {
    const ring = (cx, cy, rx, ry, deg = 0) => {
      const out = [];
      const a = (deg * Math.PI) / 180;
      const n = Math.max(24, Math.min(160, Math.ceil(Math.max(rx, ry) * 0.8)));
      for (let k = 0; k < n; k++) {
        const t = (k / n) * Math.PI * 2;
        const px = Math.cos(t) * rx;
        const py = Math.sin(t) * ry;
        out.push([cx + px * Math.cos(a) - py * Math.sin(a), cy + px * Math.sin(a) + py * Math.cos(a)]);
      }
      return out;
    };
    if (Array.isArray(item.ellipse)) {
      const [cx, cy, rx, ry, deg] = item.ellipse.map(Number);
      return ring(cx, cy, rx, ry ?? rx, deg ?? 0);
    }
    if (Array.isArray(item.circle)) {
      const [cx, cy, r] = item.circle.map(Number);
      return ring(cx, cy, r, r);
    }
    if (Array.isArray(item.rect)) {
      const [x, y, w, h, rr = 0] = item.rect.map(Number);
      if (!rr) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
      const r = Math.min(rr, w / 2, h / 2);
      const out = [];
      const corner = (cx, cy, from) => {
        for (let k = 0; k <= 6; k++) {
          const t = from + (k / 6) * (Math.PI / 2);
          out.push([cx + Math.cos(t) * r, cy + Math.sin(t) * r]);
        }
      };
      corner(x + w - r, y + r, -Math.PI / 2);
      corner(x + w - r, y + h - r, 0);
      corner(x + r, y + h - r, Math.PI / 2);
      corner(x + r, y + r, Math.PI);
      return out;
    }
    return null;
  }

  /** Resolve an explicit area before any group transform or brush sees it. Absence alone means the whole page. */
  function regionPolygons(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (keys.length !== 1) return [];
      const k = keys[0], args = value[k];
      if ((k === 'path' && typeof args === 'string') || (k === 'points' && Array.isArray(args))) value = args;
      else {
        const min = k === 'rect' ? 4 : k === 'circle' || k === 'ellipse' ? 3 : 0;
        if (!min || !Array.isArray(args) || args.length < min || args.length > (k === 'circle' ? 3 : 5) || !args.every(Number.isFinite)) return [];
        if (args[2] <= 0 || (args[3] !== undefined && args[3] <= 0) || (k === 'rect' && args[4] < 0)) return [];
        value = shapePolygon(value);
      }
    }
    const polys = typeof value === 'string' ? pathPoints(value, 3, true) : [value];
    return polys.filter((p) => Array.isArray(p) && p.length >= 3 && p.every((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1])));
  }

  /** Pressure along a stroke by its length: one number throughout, or values spread evenly from start to end. */
  function withPressure(points, pressure) {
    if (pressure === undefined) return points;
    const vals = Array.isArray(pressure) ? pressure.map(Number) : [Number(pressure)];
    if (vals.length === 1) return points.map((q) => [q[0], q[1], q[2] ?? vals[0]]);
    const lens = [0];
    for (let k = 1; k < points.length; k++) lens.push(lens[k - 1] + Math.hypot(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]));
    const total = lens[lens.length - 1] || 1;
    return points.map((q, k) => {
      const f = (lens[k] / total) * (vals.length - 1);
      const j = Math.min(vals.length - 2, Math.floor(f));
      return [q[0], q[1], q[2] ?? vals[j] + (vals[j + 1] - vals[j]) * (f - j)];
    });
  }

  /** An item's geometry in plain points and polygons: paths, shapes and pressure resolved. A stroke along a path of several pieces becomes one stroke for each. */
  function plain(item, notes, shapes) {
    const it = { ...item };
    let lost = false;
    // "@rock" names an outline kept under `shapes`: one silhouette for a mass, its texture, shading and shadow.
    const named = (v) => {
      if (typeof v !== 'string' || !v.startsWith('@')) return v;
      const found = shapes[v.slice(1)];
      if (found === undefined) {
        notes.push(`No shape "${v}"; known: ${Object.keys(shapes).join(', ') || 'none'}.`);
        lost = true;
      }
      return found;
    };
    for (const k of ['region', 'along', 'clip', 'path']) if (it[k] !== undefined) it[k] = named(it[k]);
    // Left out: without its outline a fill would cover the whole picture.
    if (lost) return [];
    const shape = shapePolygon(it);
    const area = it.region !== undefined && !(Array.isArray(it.region) && !it.region.length) ? it.region : it.fill && !shape ? it.path : undefined;
    if (area !== undefined) {
      const contours = regionPolygons(area);
      if (!contours.length) {
        notes.push(`Skipped ${it.texture ?? it.fill ?? 'item'}${it.id != null ? ` #${it.id}` : ''}: invalid region. Use at least three [x,y] points, an SVG outline or {rect:[x,y,width,height]}.`);
        return [];
      }
      it.region = contours[0];
      if (it.fill && contours.length > 1) it.contours = contours;
    }
    for (const k of ['along', 'clip']) if (typeof it[k] === 'string') it[k] = polyOf(it[k]);
    if (typeof it.path === 'string' && !it.points && (it.billow || it.smudge || it.knife || it.brush === 'knife')) {
      it.points = polyOf(it.path);
    }
    if (it.stroke || it.brush) {
      if (!it.fill && !it.strands && !it.scatter && !it.shade && !it.texture && !it.cast && !it.rays && !it.billow && !it.mist && !it.smudge && it.brush !== 'knife' && !it.knife) {
        let pieces = null;
        if (typeof it.path === 'string') {
          pieces = pathPoints(it.path);
          if (it.smooth === undefined) it.smooth = false;
        } else if (shape) pieces = [Object.assign(shape, { closed: true })];
        if (pieces) {
          if (!pieces.length) notes.push(`A stroke's path "${String(it.path).slice(0, 40)}" draws nothing.`);
          return pieces.map((pts) => ({ ...it, path: undefined, ellipse: undefined, circle: undefined, rect: undefined, points: withPressure(pts, it.pressure), closed: it.closed ?? !!pts.closed }));
        }
        if (Array.isArray(it.points) && it.pressure !== undefined) it.points = withPressure(it.points, it.pressure);
        return [it];
      }
    }
    if (shape && !it.region) it.region = shape;
    if (typeof it.path === 'string' && !it.region) it.region = polyOf(it.path);
    return [it];
  }

  /** The 2D transform a group or a placed symbol sets: move to `at`, turn by `rotate` degrees, scale (about `origin`). */
  function frameOf(g) {
    const [ax, ay] = Array.isArray(g.at) ? g.at.map(Number) : [0, 0];
    const [ox, oy] = Array.isArray(g.origin) ? g.origin.map(Number) : [0, 0];
    const [kx, ky] = Array.isArray(g.scale) ? g.scale.map(Number) : [Number(g.scale ?? 1), Number(g.scale ?? 1)];
    const r = ((Number(g.rotate) || 0) * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    // p' = at + R · S · (p - origin)
    return { a: c * kx, b: s * kx, c: -s * ky, d: c * ky, e: ax - (c * kx * ox - s * ky * oy), f: ay - (s * kx * ox + c * ky * oy), k: Math.sqrt(Math.abs(kx * ky)) };
  }
  const IDENTITY = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, k: 1 };
  const compose = (P, Q) => ({ a: P.a * Q.a + P.c * Q.b, b: P.b * Q.a + P.d * Q.b, c: P.a * Q.c + P.c * Q.d, d: P.b * Q.c + P.d * Q.d, e: P.a * Q.e + P.c * Q.f + P.e, f: P.b * Q.e + P.d * Q.f + P.f, k: P.k * Q.k });
  const apply = (T, q) => [T.a * q[0] + T.c * q[1] + T.e, T.b * q[0] + T.d * q[1] + T.f, ...q.slice(2)];

  /** Coordinates and sizes of an item moved into its group's frame. */
  function placed(item, T) {
    if (T === IDENTITY) return item;
    const it = { ...item };
    const pts = (list) => (Array.isArray(list) ? list.map((q) => apply(T, q)) : list);
    for (const k of ['points', 'region', 'along', 'clip']) if (Array.isArray(it[k])) it[k] = pts(it[k]);
    if (it.contours) it.contours = it.contours.map(pts);
    if (Array.isArray(it.from) && it.rays) it.from = apply(T, it.from);
    if (Array.isArray(it.box)) {
      const [x0, y0] = apply(T, [it.box[0], it.box[1]]);
      const [x1, y1] = apply(T, [it.box[2], it.box[3]]);
      it.box = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
    }
    const scale = (v) => (Array.isArray(v) ? v.map((n) => Number(n) * T.k) : typeof v === 'number' ? v * T.k : v);
    for (const k of ['size', 'spacing', 'length', 'spread', 'softness']) if (it[k] !== undefined && (!it.rays || k !== 'length' && k !== 'spread')) it[k] = scale(it[k]);
    if (Array.isArray(it.rotate)) it.rotate = it.rotate.map((n) => Number(n) + (Math.atan2(T.b, T.a) * 180) / Math.PI);
    return it;
  }

  /**
   * 2D projective homography mapping a source rectangle `from: [x, y, w, h]` onto a 4-corner perspective `quad`:
   * `[[x0, y0], [x1, y1], [x2, y2], [x3, y3]]` (top-left, top-right, bottom-right, bottom-left). Straight lines stay
   * straight toward their vanishing points while stroke widths foreshorten with depth.
   */
  function perspectiveItems(items, quad, fromBox, notes) {
    if (!Array.isArray(quad) || quad.length !== 4 || !quad.every((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))) {
      notes.push('quad needs four [x, y] corners in order: top-left, top-right, bottom-right, bottom-left.');
      return [];
    }
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad.map((p) => [Number(p[0]), Number(p[1])]);
    let fx = 0, fy = 0, fw = 0, fh = 0;
    if (Array.isArray(fromBox) && fromBox.length === 4 && fromBox.every((n) => Number.isFinite(Number(n))) && Number(fromBox[2]) > 0 && Number(fromBox[3]) > 0) {
      [fx, fy, fw, fh] = fromBox.map(Number);
    } else {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const visit = (pts) => {
        if (!Array.isArray(pts)) return;
        for (const q of pts) if (Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1])) {
          if (q[0] < minX) minX = q[0];
          if (q[0] > maxX) maxX = q[0];
          if (q[1] < minY) minY = q[1];
          if (q[1] > maxY) maxY = q[1];
        }
      };
      for (const it of items) {
        for (const k of ['points', 'region', 'along', 'clip']) visit(it[k]);
        if (it.contours) for (const c of it.contours) visit(c);
      }
      if (minX < Infinity) {
        fx = minX;
        fy = minY;
        fw = Math.max(1, maxX - minX);
        fh = Math.max(1, maxY - minY);
      } else {
        fw = 100;
        fh = 100;
      }
    }
    const dx1 = x1 - x2, dy1 = y1 - y2, dx2 = x3 - x2, dy2 = y3 - y2;
    const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
    const det = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(det) < 1e-6) {
      notes.push('quad corners are collinear or degenerate.');
      return [];
    }
    const g = Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9 ? 0 : (sx * dy2 - dx2 * sy) / det;
    const h = Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9 ? 0 : (dx1 * sy - sx * dy1) / det;
    const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3, c = x0;
    const d = y1 - y0 + g * y1, e = y3 - y0 + h * y3, f = y0;
    const mapPt = (px, py) => {
      const u = (px - fx) / fw;
      const v = (py - fy) / fh;
      const w = g * u + h * v + 1;
      const ww = Math.abs(w) < 1e-5 ? (w < 0 ? -1e-5 : 1e-5) : w;
      return [(a * u + b * v + c) / ww, (d * u + e * v + f) / ww];
    };
    const scaleAt = (px, py) => {
      const [ax, ay] = mapPt(px - 0.5, py);
      const [bx, by] = mapPt(px + 0.5, py);
      const [cx, cy] = mapPt(px, py - 0.5);
      const [ex, ey] = mapPt(px, py + 0.5);
      return Math.sqrt(Math.max(1e-4, Math.hypot(bx - ax, by - ay) * Math.hypot(ex - cx, ey - cy)));
    };
    const kMid = scaleAt(fx + fw * 0.5, fy + fh * 0.5);
    const subdivStep = Math.max(4, Math.min(fw, fh) / 14);
    const densify = (pts, withP) => {
      if (!Array.isArray(pts) || pts.length < 2) return pts;
      const out = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i], p1 = pts[i + 1];
        const seg = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
        const n = Math.max(1, Math.min(32, Math.ceil(seg / subdivStep)));
        for (let j = 0; j < n; j++) {
          const t = j / n;
          const x = p0[0] + (p1[0] - p0[0]) * t;
          const y = p0[1] + (p1[1] - p0[1]) * t;
          if (withP) {
            const pr = (p0[2] ?? 0.7) + ((p1[2] ?? 0.7) - (p0[2] ?? 0.7)) * t;
            out.push([x, y, pr]);
          } else out.push([x, y, ...p0.slice(2)]);
        }
      }
      const last = pts[pts.length - 1];
      out.push(withP ? [last[0], last[1], last[2] ?? 0.7] : [...last]);
      if (pts.closed) out.closed = true;
      return out;
    };
    return items.map((orig) => {
      const it = { ...orig };
      const mapPoly = (list) => {
        if (!Array.isArray(list)) return list;
        const mapped = list.map((q) => {
          const [mx, my] = mapPt(q[0], q[1]);
          return [mx, my, ...q.slice(2)];
        });
        if (list.closed) mapped.closed = true;
        return mapped;
      };
      if (Array.isArray(it.points)) {
        const dense = densify(it.points, true);
        let kAcc = 0;
        for (const q of dense) kAcc += scaleAt(q[0], q[1]);
        const kLocal = dense.length ? kAcc / dense.length : kMid;
        const mapped = dense.map((q) => {
          const [mx, my] = mapPt(q[0], q[1]);
          const k = scaleAt(q[0], q[1]);
          const pr = clamp((q[2] ?? 0.7) * (k / Math.max(1e-3, kLocal)), 0.08, 1.4);
          return [mx, my, pr];
        });
        if (it.points.closed) mapped.closed = true;
        it.points = mapped;
        if (it.size !== undefined) it.size = Array.isArray(it.size) ? it.size.map((n) => Number(n) * kLocal) : Number(it.size) * kLocal;
      } else {
        const scale = (v) => (Array.isArray(v) ? v.map((n) => Number(n) * kMid) : typeof v === 'number' ? v * kMid : v);
        for (const k of ['size', 'spacing', 'length', 'spread', 'softness']) if (it[k] !== undefined && !it.rays) it[k] = scale(it[k]);
      }
      for (const k of ['region', 'along', 'clip']) if (Array.isArray(it[k])) it[k] = mapPoly(densify(it[k], false));
      if (it.contours) it.contours = it.contours.map((c) => mapPoly(densify(c, false)));
      return it;
    });
  }

  /**
   * The document as the painter takes it: every group and placed symbol (`use`) expanded into its items in the
   * page's coordinates, and every path and shape turned into points and polygons. A symbol is drawn once in its
   * own frame (say a leaf 100 px long around 0,0) and placed as often as needed, each with its own position,
   * turn, size and colour.
   */
  function prepare(doc, notes) {
    const symbols = doc.symbols ?? {};
    const expand = (items, T, depth) => {
      const out = [];
      for (const raw of items ?? []) {
        if (!raw || typeof raw !== 'object') continue;
        if (raw.group || raw.use) {
          if (depth > 8) {
            notes.push('Groups and symbols nest more than 8 deep; the deeper ones are left out.');
            continue;
          }
          const inner = raw.group ?? symbols[raw.use];
          if (!Array.isArray(inner)) {
            notes.push(`No symbol "${raw.use}"; known: ${Object.keys(symbols).join(', ') || 'none'}.`);
            continue;
          }
          let kids = raw.quad
            ? perspectiveItems(expand(inner, IDENTITY, depth + 1), raw.quad, raw.from, notes).map((c) => placed(c, compose(T, frameOf(raw))))
            : expand(inner, compose(T, frameOf(raw)), depth + 1);
          if (raw.color) kids = kids.map((c) => ({ ...c, color: raw.color }));
          if (raw.opacity !== undefined) kids = kids.map((c) => ({ ...c, opacity: (c.opacity ?? 1) * Number(raw.opacity) }));
          out.push(...kids);
          continue;
        }
        for (const it of plain(raw, notes, doc.shapes ?? {})) out.push(placed(it, T));
      }
      return out;
    };
    return { ...doc, layers: (doc.layers ?? []).map((l) => ({ ...l, items: expand(l.items, IDENTITY, 0) })) };
  }

