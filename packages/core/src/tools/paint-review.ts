export interface PaintLoupe {
  id: string;
  label: string;
  box: [number, number, number, number];
}

export interface PaintReviewMeta {
  tones?: [number, number, number];
  hiSatPct?: number;
  blackHolePct?: number;
  loupes?: PaintLoupe[];
}

function loupeCropStyle(png: string, W: number, H: number, box: [number, number, number, number], outW: number, outH: number): string {
  const [bx, by, bw, bh] = box;
  const z = Math.min(outW / Math.max(1, bw), outH / Math.max(1, bh));
  const rw = bw * z;
  const rh = bh * z;
  const ox = (outW - rw) * 0.5 - bx * z;
  const oy = (outH - rh) * 0.5 - by * z;
  return `width:${outW}px;height:${outH}px;background:#1c2026 url(${png}) ${ox.toFixed(1)}px ${oy.toFixed(1)}px/${(W * z).toFixed(1)}px ${(H * z).toFixed(1)}px no-repeat`;
}

/** The picture with a 50 px grid plus an Artist's Optical Critique sidebar: 3-value squint, horizontal mirror, and two auto-targeted 2x pixel loupes (Focal + Contact/Detail). */
export function reviewPage(png: string, w: number, h: number, tile: boolean, squint?: string | null, meta?: PaintReviewMeta): { html: string; width: number; height: number } {
  const viewScale = !tile && Math.max(w, h) > 840 ? 840 / Math.max(w, h) : 1;
  const vw = Math.max(1, Math.round(w * viewScale));
  const vh = Math.max(1, Math.round(h * viewScale));
  const sw = +(1 / viewScale).toFixed(2);
  const fsPx = Math.round(10.5 / viewScale);
  const lines: string[] = [];
  for (let x = 50; x < w; x += 50) lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${h}" class="${x % 100 ? 'minor' : 'major'}"/>`);
  for (let y = 50; y < h; y += 50) lines.push(`<line x1="0" y1="${y}" x2="${w}" y2="${y}" class="${y % 100 ? 'minor' : 'major'}"/>`);
  const labels: string[] = [];
  for (let x = 100; x < w; x += 100) labels.push(`<text x="${x + 3}" y="${Math.round(12 / viewScale)}">${x}</text>`);
  for (let y = 100; y < h; y += 100) labels.push(`<text x="3" y="${y - 3}">${y}</text>`);
  const loupes = !tile && meta?.loupes?.length ? meta.loupes.slice(0, 2) : [];
  const locColors = ['#d97706', '#0284c7'];
  const tagH = Math.round(14 / viewScale);
  const tagW = Math.round(16 / viewScale);
  const locators = loupes.map((lp, i) => {
    const [bx, by, bw, bh] = lp.box;
    const col = locColors[i % locColors.length];
    return `<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" fill="none" stroke="${col}" stroke-width="${+(2 / viewScale).toFixed(2)}" stroke-dasharray="${Math.round(6 / viewScale)} ${Math.round(4 / viewScale)}"/><rect x="${bx}" y="${Math.max(0, by - tagH)}" width="${tagW}" height="${tagH}" fill="${col}"/><text x="${bx + Math.round(4 / viewScale)}" y="${Math.max(Math.round(10 / viewScale), by - Math.round(3 / viewScale))}" style="fill:#fff;font-weight:700">${lp.id}</text>`;
  }).join('');
  const repeat = tile ? `<div class="tile" style="width:${w * 2}px;height:${h * 2}px;background:url(${png}) 0 0/${w}px ${h}px repeat"></div>` : '';
  const tones = meta?.tones;
  const aspect = Math.max(0.45, Math.min(2.2, h / Math.max(1, w)));
  const miniW = 142;
  const miniH = Math.max(58, Math.min(124, Math.round(miniW * aspect)));
  const lpW = 294;
  const lpH = 180;
  const sideCards = !tile && (squint || loupes.length)
    ? `<div class="side">
        <div class="row">
          ${squint ? `<div class="card"><img src="${squint}" width="${miniW}" height="${miniH}" style="display:block;image-rendering:pixelated"><div class="cap">3-VALUE SQUINT</div></div>` : ''}
          <div class="card"><img src="${png}" width="${miniW}" height="${miniH}" style="display:block;transform:scaleX(-1);object-fit:cover"><div class="cap">MIRROR FLIP</div></div>
        </div>
        <div class="meta">dark ${tones?.[0] ?? 0}% · mid ${tones?.[1] ?? 0}% · light ${tones?.[2] ?? 0}% · hi-sat ${meta?.hiSatPct ?? 0}%${(meta?.blackHolePct ?? 0) >= 5 ? ` · black ${meta?.blackHolePct}%` : ''}</div>
        ${loupes.map((lp, i) => `<div class="card"><div style="${loupeCropStyle(png, w, h, lp.box, lpW, lpH)}"></div><div class="cap"><span class="tag" style="background:${locColors[i % locColors.length]}">${lp.id}</span> ${lp.label} (${lp.box[0]},${lp.box[1]} ${lp.box[2]}×${lp.box[3]})</div></div>`).join('')}
      </div>`
    : '';
  const sideW = tile ? w * 2 + 20 : sideCards ? lpW + 20 : 0;
  const sideH = tile ? h * 2 : sideCards ? miniH + 52 + loupes.length * (lpH + 30) : 0;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#e9ebed;font:11px ui-monospace,Consolas,monospace;display:flex;gap:14px;padding:14px;align-items:flex-start}
.pic{position:relative;width:${vw}px;height:${vh}px;background:repeating-conic-gradient(#d9dcdf 0 25%,#f4f5f6 0 50%) 0 0/16px 16px;box-shadow:0 0 0 1px #9aa1a8}
.pic img,.pic svg{position:absolute;inset:0}
line{stroke-width:${sw}}.minor{stroke:rgba(20,90,200,.13)}.major{stroke:rgba(20,90,200,.34)}
text{fill:rgba(20,70,170,.85);font-size:${fsPx}px}
.tile{box-shadow:0 0 0 1px #9aa1a8}
.side{width:${lpW}px;display:flex;flex-direction:column;gap:8px;color:#24292f}
.row{display:flex;gap:8px}
.card{background:#f7f8fa;box-shadow:0 0 0 1px #aeb5bd;overflow:hidden}
.cap{padding:3px 6px;font-size:10px;letter-spacing:.02em;color:#32383f;background:#eef0f3;border-top:1px solid #cfd5dc}
.meta{font-size:10px;color:#24292f;background:#dfe3e8;padding:4px 6px;border-radius:2px}
.tag{display:inline-block;padding:0 5px;color:#fff;font-weight:700;border-radius:2px;margin-right:4px}
</style></head><body><div class="pic"><img src="${png}" width="${vw}" height="${vh}"><svg viewBox="0 0 ${w} ${h}" width="${vw}" height="${vh}">${lines.join('')}${labels.join('')}${locators}</svg></div>${repeat}${sideCards}</body></html>`;
  return { html, width: vw + 28 + sideW, height: Math.max(vh, sideH) + 28 };
}

/** Standalone 4-quadrant Optical Proof Sheet (Squint Notan, Mirror Flip, 2x Focal Loupe, 2x Contact/Detail Loupe) for final self-critique. */
export function proofPage(png: string, w: number, h: number, squint?: string | null, meta?: PaintReviewMeta): { html: string; width: number; height: number } {
  const pw = 580;
  const ph = 340;
  const loupes = meta?.loupes?.slice(0, 2) ?? [];
  const locColors = ['#d97706', '#0284c7'];
  const tones = meta?.tones;
  const fitW = Math.min(pw, Math.round(ph * (w / Math.max(1, h))));
  const fitH = Math.min(ph, Math.round(pw * (h / Math.max(1, w))));
  const q1 = squint
    ? `<div class="cell"><div class="stage"><img src="${squint}" width="${fitW}" height="${fitH}" style="image-rendering:pixelated"></div><div class="cap">1 · 3-VALUE SQUINT (dark ${tones?.[0] ?? 0}% · mid ${tones?.[1] ?? 0}% · light ${tones?.[2] ?? 0}% · hi-sat ${meta?.hiSatPct ?? 0}%)</div></div>`
    : `<div class="cell"><div class="stage"><img src="${png}" width="${fitW}" height="${fitH}" style="filter:grayscale(1) contrast(1.4)"></div><div class="cap">1 · VALUE CHECK</div></div>`;
  const q2 = `<div class="cell"><div class="stage"><img src="${png}" width="${fitW}" height="${fitH}" style="transform:scaleX(-1)"></div><div class="cap">2 · HORIZONTAL MIRROR (check lean, symmetry &amp; balance)</div></div>`;
  const q3 = loupes[0]
    ? `<div class="cell"><div style="${loupeCropStyle(png, w, h, loupes[0].box, pw, ph)}"></div><div class="cap"><span class="tag" style="background:${locColors[0]}">A</span> ${loupes[0].label} (${loupes[0].box[0]},${loupes[0].box[1]} ${loupes[0].box[2]}×${loupes[0].box[3]})</div></div>`
    : `<div class="cell"><div class="stage"><img src="${png}" width="${fitW}" height="${fitH}"></div><div class="cap">3 · FULL VIEW</div></div>`;
  const q4 = loupes[1]
    ? `<div class="cell"><div style="${loupeCropStyle(png, w, h, loupes[1].box, pw, ph)}"></div><div class="cap"><span class="tag" style="background:${locColors[1]}">B</span> ${loupes[1].label} (${loupes[1].box[0]},${loupes[1].box[1]} ${loupes[1].box[2]}×${loupes[1].box[3]})</div></div>`
    : `<div class="cell"><div class="stage"><img src="${png}" width="${fitW}" height="${fitH}"></div><div class="cap">4 · FULL VIEW</div></div>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;padding:16px;background:#dfe2e6;font:11px ui-monospace,Consolas,monospace;color:#24292f}
.grid{display:grid;grid-template-columns:${pw}px ${pw}px;gap:14px}
.cell{background:#f7f8fa;box-shadow:0 0 0 1px #9aa1a8;overflow:hidden}
.stage{width:${pw}px;height:${ph}px;background:#1f2329;display:flex;align-items:center;justify-content:center}
.cap{padding:5px 8px;background:#eef0f3;border-top:1px solid #cfd5dc;font-size:10px;letter-spacing:.03em}
.tag{display:inline-block;padding:0 5px;color:#fff;font-weight:700;border-radius:2px;margin-right:4px}
</style></head><body><div class="grid">${q1}${q2}${q3}${q4}</div></body></html>`;
  return { html, width: pw * 2 + 46, height: (ph + 26) * 2 + 46 };
}

export interface SpriteSheetMeta {
  size: [number, number];
  nativeSize: [number, number];
  scale: number;
  frameSize: [number, number];
  nativeFrameSize: [number, number];
  cols: number;
  rows: number;
  padding: number;
  frames: { index: number; col: number; row: number; x: number; y: number; w: number; h: number }[];
  animations: Record<string, { frames: number[]; fps: number }>;
}

/** Crisp pixel-art review sheet: integer-zoomed pixelated view, adaptive 8/16px or spritesheet cell grid, 1× actual-size preview & mirror/tile check. */
export function pixelReviewPage(
  png: string,
  nativeW: number,
  nativeH: number,
  tile: boolean,
  pxMeta?: { uniqueColors?: number; transparentPct?: number; scale?: number; palette?: string | null } | null,
  sheet?: SpriteSheetMeta | null,
): { html: string; width: number; height: number } {
  const z = Math.max(1, Math.min(12, Math.floor(780 / Math.max(nativeW, nativeH))));
  const vw = nativeW * z;
  const vh = nativeH * z;
  const step = nativeW <= 32 && nativeH <= 32 ? 8 : nativeW <= 128 && nativeH <= 128 ? 16 : nativeW <= 256 ? 32 : 64;
  const lines: string[] = [];
  if (z >= 6 && nativeW <= 96 && nativeH <= 96) {
    for (let x = 1; x < nativeW; x++) lines.push(`<line x1="${x * z}" y1="0" x2="${x * z}" y2="${vh}" class="px"/>`);
    for (let y = 1; y < nativeH; y++) lines.push(`<line x1="0" y1="${y * z}" x2="${vw}" y2="${y * z}" class="px"/>`);
  }
  for (let x = step; x < nativeW; x += step) lines.push(`<line x1="${x * z}" y1="0" x2="${x * z}" y2="${vh}" class="major"/>`);
  for (let y = step; y < nativeH; y += step) lines.push(`<line x1="0" y1="${y * z}" x2="${vw}" y2="${y * z}" class="major"/>`);
  const labels: string[] = [];
  for (let x = step; x < nativeW; x += step) labels.push(`<text x="${x * z + 2}" y="11">${x}</text>`);
  for (let y = step; y < nativeH; y += step) labels.push(`<text x="2" y="${y * z - 2}">${y}</text>`);
  const cellBoxes = sheet?.frames?.length
    ? sheet.frames.map((f) => {
        const s = Math.max(1, sheet.scale || 1);
        const fx = (f.x / s) * z, fy = (f.y / s) * z, fw = (f.w / s) * z, fh = (f.h / s) * z;
        return `<rect x="${fx}" y="${fy}" width="${fw}" height="${fh}" fill="none" stroke="#d97706" stroke-width="1.5" stroke-dasharray="4 3"/><text x="${fx + 3}" y="${fy + 11}" style="fill:#d97706;font-weight:700">#${f.index}</text>`;
      }).join('')
    : '';
  const tileZ = Math.max(1, Math.min(4, Math.floor(180 / Math.max(nativeW, nativeH))));
  const tw = nativeW * tileZ, th = nativeH * tileZ;
  const sideW = Math.max(240, tile ? tw * 2 + 12 : 250);
  const actualW = Math.min(220, nativeW * Math.max(1, nativeW < 48 ? 2 : 1));
  const actualH = Math.round((actualW * nativeH) / Math.max(1, nativeW));
  const mirrorW = Math.min(220, vw);
  const mirrorH = Math.round((mirrorW * nativeH) / Math.max(1, nativeW));
  const infoBits = [
    `${nativeW}×${nativeH}px (${z}× view)`,
    pxMeta?.scale && pxMeta.scale > 1 ? `export ${pxMeta.scale}×` : null,
    typeof pxMeta?.uniqueColors === 'number' ? `${pxMeta.uniqueColors} colors` : null,
    pxMeta?.palette ? `pal:${pxMeta.palette}` : null,
    sheet?.frames?.length ? `${sheet.frames.length} frames` : null,
  ].filter(Boolean).join(' · ');
  const side = tile
    ? `<div class="side"><div class="card"><div style="width:${tw * 2}px;height:${th * 2}px;background:url(${png}) 0 0/${tw}px ${th}px repeat;image-rendering:pixelated"></div><div class="cap">2×2 SEAMLESS TILE (${tileZ}×)</div></div><div class="meta">${infoBits}</div></div>`
    : `<div class="side"><div class="card"><div class="stage"><img src="${png}" width="${actualW}" height="${actualH}" class="pix"></div><div class="cap">ACTUAL / ${actualW === nativeW ? '1×' : '2×'} SILHOUETTE</div></div><div class="card"><div class="stage dark"><img src="${png}" width="${mirrorW}" height="${mirrorH}" class="pix" style="transform:scaleX(-1)"></div><div class="cap">DARK BG + MIRROR FLIP</div></div><div class="meta">${infoBits}</div></div>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#e9ebed;font:11px ui-monospace,Consolas,monospace;display:flex;gap:16px;padding:16px;align-items:flex-start}
.pic{position:relative;width:${vw}px;height:${vh}px;background:repeating-conic-gradient(#d0d5db 0 25%,#eff1f4 0 50%) 0 0/12px 12px;box-shadow:0 0 0 1px #8b949e}
.pic img,.pic svg{position:absolute;inset:0}
.pix,.pic img{image-rendering:pixelated;image-rendering:crisp-edges;display:block}
line{stroke-width:1}.px{stroke:rgba(0,0,0,.09)}.major{stroke:rgba(20,90,200,.38)}
text{fill:rgba(15,65,165,.9);font-size:10px}
.side{width:${sideW}px;display:flex;flex-direction:column;gap:10px;color:#24292f}
.card{background:#f7f8fa;box-shadow:0 0 0 1px #aeb5bd;overflow:hidden}
.stage{padding:12px;display:flex;align-items:center;justify-content:center;background:repeating-conic-gradient(#d9dcdf 0 25%,#f4f5f6 0 50%) 0 0/10px 10px}
.stage.dark{background:#151821}
.cap{padding:4px 6px;font-size:10px;color:#32383f;background:#eef0f3;border-top:1px solid #cfd5dc}
.meta{font-size:10px;color:#24292f;background:#dfe3e8;padding:5px 7px;border-radius:2px}
</style></head><body><div class="pic"><img src="${png}" width="${vw}" height="${vh}"><svg width="${vw}" height="${vh}">${lines.join('')}${labels.join('')}${cellBoxes}</svg></div>${side}</body></html>`;
  return { html, width: vw + sideW + 48, height: Math.max(vh, tile ? th * 2 + 64 : actualH + mirrorH + 140) + 32 };
}

/** A cutout on white, on near-black and on a checkerboard: a fringe of the old ground or a hole shows on one of them. */
export function cutSheet(png: string, w: number, h: number, pixelated = false): { html: string; width: number; height: number } {
  const pix = pixelated || Math.max(w, h) <= 128;
  const k = pix && Math.max(w, h) < 240 ? Math.max(1, Math.min(8, Math.floor(256 / Math.max(w, h)))) : Math.min(1, 420 / Math.max(w, h));
  const W = Math.max(1, Math.round(w * k));
  const H = Math.max(1, Math.round(h * k));
  const imgStyle = pix ? 'image-rendering:pixelated;image-rendering:crisp-edges;' : '';
  const cell = (ground: string) => `<div style="width:${W}px;height:${H}px;background:${ground};box-shadow:0 0 0 1px #9aa1a8"><img src="${png}" width="${W}" height="${H}" style="${imgStyle}"></div>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#e9ebed;display:flex;gap:20px;padding:20px;align-items:flex-start}img{display:block}</style></head><body>${cell('#ffffff')}${cell('#16181b')}${cell('repeating-conic-gradient(#d9dcdf 0 25%,#f4f5f6 0 50%) 0 0/16px 16px')}</body></html>`;
  return { html, width: W * 3 + 80, height: H + 40 };
}

/** Decode once, carry the cropped canvas into fitting, then measure the delivered pixels. */
export const TRIM_PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body><script>
window.__cutAnalyze = async (url, { needTrim, trimMargin, needFit, pixelated, key }) => {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  function trim(c, margin) {
    const g = c.getContext('2d');
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
    for (let y = 0; y < c.height; y++)
      for (let x = 0; x < c.width; x++)
        if (d[(y * c.width + x) * 4 + 3] > 8) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
    if (x1 < 0) return {};
    const m = Math.max(0, Math.round(Number(margin) || 0));
    x0 = Math.max(0, x0 - m);
    y0 = Math.max(0, y0 - m);
    x1 = Math.min(c.width - 1, x1 + m);
    y1 = Math.min(c.height - 1, y1 + m);
    const o = document.createElement('canvas');
    o.width = x1 - x0 + 1;
    o.height = y1 - y0 + 1;
    const og = o.getContext('2d');
    og.imageSmoothingEnabled = m > 0;
    og.drawImage(c, x0, y0, o.width, o.height, 0, 0, o.width, o.height);
    return { canvas: o, box: [x0, y0, o.width, o.height] };
  }
  function stats(c) {
    const g = c.getContext('2d');
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const W = c.width, H = c.height;
    let opaque = 0, clear = 0, fringe = 0, uncut = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
    const keyDist = (i) => {
      if (!Array.isArray(key)) return 999;
      const r = d[i], gr = d[i + 1], b = d[i + 2];
      const s = r + gr + b, ks = key[0] + key[1] + key[2];
      return s < 45 || ks < 45
        ? Math.hypot(r - key[0], gr - key[1], b - key[2])
        : Math.hypot(r / s - key[0] / ks, gr / s - key[1] / ks, b / s - key[2] / ks) * 706.7 + (Math.abs(s - ks) / 3) * 0.35;
    };
    const nearClear = (x, y) => {
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H || d[(ny * W + nx) * 4 + 3] < 10) return true;
      }
      return false;
    };
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const a = d[i + 3];
        if (a > 200) opaque++;
        if (a < 10) clear++;
        else {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
          if (Array.isArray(key)) {
            const kd = keyDist(i);
            if ((a < 250 || nearClear(x, y)) && kd < 75) fringe++;
            else if (a >= 200 && !nearClear(x, y) && kd < 45) uncut++;
          }
        }
      }
    const n = W * H;
    const at = (x, y) => d[(y * W + x) * 4 + 3];
    const corners = [at(0, 0), at(W - 1, 0), at(0, H - 1), at(W - 1, H - 1)].filter((a) => a < 10).length;
    return { opaque: opaque / n, clear: clear / n, box: x1 < 0 ? null : [x0, y0, x1 - x0 + 1, y1 - y0 + 1], corners, fringe: Array.isArray(key) ? fringe : undefined, uncut: Array.isArray(key) ? uncut : undefined };
  }
  function fit(source, W, H) {
    let src = source, w = src.width, h = src.height;
    const k = Math.min(W / w, H / h);
    if (pixelated) {
      const ik = k >= 1 ? Math.floor(k) : k;
      const fw = Math.max(1, Math.round(w * ik));
      const fh = Math.max(1, Math.round(h * ik));
      const o = document.createElement('canvas');
      o.width = W;
      o.height = H;
      const g = o.getContext('2d');
      g.imageSmoothingEnabled = false;
      g.drawImage(src, Math.round((W - fw) / 2), Math.round((H - fh) / 2), fw, fh);
      return o;
    }
    // Halved step by step down to twice the size, then drawn once: one big step down leaves jagged edges.
    const tw = w * k;
    const th = h * k;
    while (w > tw * 2 && h > th * 2) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w / 2));
      c.height = Math.max(1, Math.round(h / 2));
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(src, 0, 0, c.width, c.height);
      src = c;
      w = c.width;
      h = c.height;
    }
    const fw = Math.max(1, Math.round(source.width * k));
    const fh = Math.max(1, Math.round(source.height * k));
    const o = document.createElement('canvas');
    o.width = W;
    o.height = H;
    const g = o.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, Math.round((W - fw) / 2), Math.round((H - fh) / 2), fw, fh);
    return o;
  }
  const cropped = needTrim ? trim(c, trimMargin) : {};
  const base = cropped.canvas || c;
  const result = needFit ? fit(base, ...needFit) : base;
  return { png: result !== c ? result.toDataURL('image/png') : null, box: cropped.box, stats: stats(result) };
};
</script></body></html>`;

/** A part of the picture enlarged, for looking at fine work: up to 3x normally, or up to 16x integer nearest-neighbor in pixel mode. */
export function lookPage(png: string, W: number, H: number, box: number[], pixelated = false): { html: string; width: number; height: number; zoom: number } {
  const x = Math.max(0, Math.min(W - 1, Math.round(box[0])));
  const y = Math.max(0, Math.min(H - 1, Math.round(box[1])));
  const w = Math.max(4, Math.min(W - x, Math.round(box[2])));
  const h = Math.max(4, Math.min(H - y, Math.round(box[3])));
  const zoom = pixelated ? Math.max(1, Math.min(16, Math.floor(900 / Math.max(w, h)))) : Math.max(1, Math.min(3, 900 / Math.max(w, h)));
  const width = Math.round(w * zoom);
  const height = Math.round(h * zoom);
  const pixCss = pixelated ? 'image-rendering:pixelated;image-rendering:crisp-edges;' : '';
  const html = `<!doctype html><html><body style="margin:0"><div style="width:${width}px;height:${height}px;background:url(${png}) ${-x * zoom}px ${-y * zoom}px/${W * zoom}px ${H * zoom}px no-repeat;${pixCss}"></div></body></html>`;
  return { html, width, height, zoom };
}
